//! Service discovery is task-local. Only a validated display target leaves the registry.
use super::{PROVIDERS, Query, ServiceTool, api};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

pub(in crate::features::ai) const LIST: &str = r#"ctx=$(kubectl config current-context) && test -n "$ctx" && printf '%s\n' "$ctx" && kubectl --context="$ctx" --request-timeout=8s get services -A -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.metadata.namespace}{"\t"}{.metadata.uid}{"\t"}{.metadata.resourceVersion}{"\t"}{.spec.type}{"\t"}{.spec.selector.app\.kubernetes\.io/name}{"\t"}{.spec.selector.app}{"\t"}{.spec.selector.app\.kubernetes\.io/component}{"\t"}{.spec.selector.component}{"\t"}{range .spec.ports[*]}{.name}{":"}{.port}{":"}{.protocol}{":"}{.appProtocol}{","}{end}{"\n"}{end}{"PIXIU_END\n"}'"#;

#[derive(Clone)]
pub(in crate::features::ai) struct Route {
    provider: &'static str,
    context: String,
    revision: String,
    namespace: String,
    service: String,
    port: String,
    scheme: &'static str,
    target: String,
}

pub(in crate::features::ai) fn dns(s: &str) -> bool {
    (1..=63).contains(&s.len())
        && !s.starts_with('-')
        && !s.ends_with('-')
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn token(s: &str) -> bool {
    (1..=256).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-@:/".contains(&b))
}

fn scheme(name: &str, number: u16, app: &str, default: Option<u16>) -> Option<&'static str> {
    match (name, app) {
        ("https" | "https-web" | "web-https", "" | "https") => Some("https"),
        ("http" | "http-web" | "web" | "web-http" | "web-ui" | "http-ui", "" | "http") => {
            Some("http")
        }
        ("", "" | "http") if Some(number) == default => Some("http"),
        ("", "https") if Some(number) == default => Some("https"),
        _ => None,
    }
}

#[derive(Default)]
pub(in crate::features::ai) struct Services {
    routes: Vec<Route>,
}

// Not a route: a prior selection may only identify a freshly discovered Service.
#[derive(Clone, PartialEq)]
pub(in crate::features::ai) struct Candidate {
    pub target: String,
    provider: &'static str,
    context: String,
    uid: String,
}

pub(in crate::features::ai) fn discovery_hint() -> String {
    let capabilities = PROVIDERS
        .iter()
        .filter(|p| p.proxy.is_some())
        .map(|p| {
            let operations = p
                .tools
                .values()
                .map(|op| op.label.as_str())
                .collect::<Vec<_>>();
            format!("{}：{}", p.name, operations.join("；"))
        })
        .collect::<Vec<_>>();
    format!(
        "集群内服务的查询入口，不依赖本机监听。先单独调用 ssh_k8s_services，下一轮按已发现的目标选择新注册的工具。可发现的能力：{}",
        capabilities.join("。")
    )
}

pub(in crate::features::ai) fn supports(tool: ServiceTool) -> bool {
    tool.provider.proxy.is_some()
}

impl Services {
    pub(in crate::features::ai) fn parse(text: &str) -> Result<(Self, Value)> {
        let mut lines = text.lines();
        ensure!(
            lines.next_back() == Some("PIXIU_END"),
            "incomplete service list"
        );
        let ctx = lines.next().context("missing context")?;
        let mut routes = Vec::new();
        let mut items = Vec::new();
        let mut candidates = Vec::new();
        for line in lines {
            let fields: Vec<_> = line.split('\t').collect();
            let [name, ns, uid, rv, kind, app, legacy, component, role, ports] = fields[..] else {
                anyhow::bail!("invalid service projection")
            };
            ensure!(dns(name) && dns(ns), "invalid service");
            let selector = if app.is_empty() { legacy } else { app };
            let provider = PROVIDERS.iter().find(|p| {
                p.proxy.as_ref().is_some_and(|proxy| {
                    proxy.selectors.iter().any(|s| s == selector)
                        && [component, role]
                            .into_iter()
                            .all(|s| s.is_empty() || proxy.roles.iter().any(|r| r == s))
                })
            });
            let server = token(ctx)
                && token(uid)
                && !uid.contains(':')
                && token(rv)
                && matches!(kind, "ClusterIP" | "NodePort" | "LoadBalancer");
            let mut numbers = Vec::new();
            let before = routes.len();
            for raw in ports.split_terminator(',') {
                let parts: Vec<_> = raw.split(':').collect();
                let [port, number, protocol, app_protocol] = parts[..] else {
                    anyhow::bail!("invalid service port")
                };
                let number = number.parse::<u16>()?;
                ensure!(number > 0, "invalid service port");
                numbers.push(json!({"port":number}));
                if server
                    && protocol == "TCP"
                    && (port.is_empty() || dns(port))
                    && let Some(provider) = provider
                    && let Some(scheme) = scheme(port, number, app_protocol, provider.ssh.port)
                {
                    routes.push(Route {
                        provider: &provider.id,
                        context: ctx.into(),
                        revision: format!("{uid}:{rv}"),
                        namespace: ns.into(),
                        service: name.into(),
                        port: port.into(),
                        scheme,
                        target: format!("{ns}/{name}:{number}"),
                    });
                }
            }
            let rows = if routes.len() > before {
                &mut candidates
            } else {
                &mut items
            };
            rows.push(json!({"metadata":{"name":name,"namespace":ns},"spec":{"ports":numbers}}));
        }
        // Prioritize candidates for display, but discover them before any report truncation.
        candidates.append(&mut items);
        Ok((
            Self { routes },
            api::report("k8s_services", &json!({"items":candidates}))?,
        ))
    }

    pub(in crate::features::ai) fn hint(&self) -> String {
        PROVIDERS
            .iter()
            .filter(|p| p.proxy.is_some())
            .map(|p| {
                let targets = self.targets(&p.id);
                match targets.len() {
                    0 => format!("未识别到可代理的 {} Service，不能排除自定义部署。", p.name),
                    n if n > 16 => format!(
                        "发现 {n} 个 {} 候选，范围过大，请使用已配置的连接。",
                        p.name
                    ),
                    n => format!("发现 {n} 个 {} 候选：{}。", p.name, targets.join("、")),
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn targets(&self, provider: &str) -> Vec<&str> {
        self.routes
            .iter()
            .filter(|r| r.provider == provider)
            .map(|r| r.target.as_str())
            .collect()
    }

    pub(in crate::features::ai) fn identity(&self, target: &str) -> Option<Candidate> {
        let mut matches = self.routes.iter().filter(|r| r.target == target);
        let r = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        Some(Candidate {
            target: r.target.clone(),
            provider: r.provider,
            context: r.context.clone(),
            uid: r.revision.split_once(':')?.0.to_owned(),
        })
    }

    pub(in crate::features::ai) fn changed(&self, prior: &Candidate) -> bool {
        self.identity(&prior.target).as_ref() != Some(prior)
    }

    pub(in crate::features::ai) fn tools(&self) -> impl Iterator<Item = (ServiceTool, Vec<&str>)> {
        ServiceTool::all().filter(|t| supports(*t)).filter_map(|t| {
            let targets = self.targets(t.service());
            (1..=16).contains(&targets.len()).then_some((t, targets))
        })
    }

    pub(in crate::features::ai) fn definitions(&self) -> impl Iterator<Item = Value> + '_ {
        self.tools().map(|(tool, targets)| {
            let mut params = tool.schema();
            params["properties"]["target"] = json!({"type":"string","enum":targets});
            if targets.len() > 1 {
                if params["required"].is_null() {
                    params["required"] = json!([]);
                }
                params["required"].as_array_mut().unwrap().push(json!("target"));
            }
            json!({"type":"function","function":{
                "name":format!("ssh_cluster_{}",tool.name),
                "description":format!("Kubernetes Service Proxy · {}：{}。仅查用户指定或唯一候选。",tool.provider.name,tool.description()),
                "parameters":params
            }})
        })
    }

    pub(in crate::features::ai) fn resolve(&self, name: &str, args: &Value) -> Result<Value> {
        let (tool, targets) = self
            .tools()
            .find(|(tool, _)| tool.name == name)
            .context("集群查询不可用")?;
        let target = args["target"]
            .as_str()
            .or_else(|| (targets.len() == 1).then_some(targets[0]))
            .context("请先指定唯一的集群服务")?;
        let query = tool.query(args, Some(target)).context("集群查询参数无效")?;
        let route = self
            .routes
            .iter()
            .find(|r| r.matches(tool, target))
            .context("需要已发现的唯一服务目标")?;
        let label = format!(
            "Kubernetes · {} · {}：{}（{} 服务代理）",
            route.target,
            tool.provider.name,
            query.label(),
            route.scheme
        );
        Ok(
            json!({"name":format!("ssh_cluster_{name}"),"kind":"builtin","sshService":tool.service(),
            "clusterSource":route.target,"label":label,"command":label,"arguments":args}),
        )
    }

    pub(in crate::features::ai) fn route(&self, step: &Value) -> Option<Route> {
        let (query, super::Source::Cluster(target)) = Query::bound(step)? else {
            return None;
        };
        self.routes
            .iter()
            .find(|r| r.matches(query.tool, target))
            .cloned()
    }
}

impl Route {
    pub(super) fn matches(&self, tool: ServiceTool, target: &str) -> bool {
        self.provider == tool.service() && self.target == target && tool.provider.proxy.is_some()
    }
    pub(super) fn command(&self, query: Query) -> Result<String> {
        ensure!(
            self.matches(query.tool, &self.target),
            "invalid proxy query"
        );
        let Self {
            context,
            revision,
            namespace,
            service,
            port,
            scheme,
            ..
        } = self;
        let path = api::path(query)?;
        // Recheck identity after approval. No fallback to another context or direct URL.
        Ok(format!(
            r#"ctx=$(kubectl config current-context) && test "$ctx" = '{context}' || exit 41
rev=$(kubectl --context="$ctx" --request-timeout=6s get service {service} -n {namespace} -o jsonpath='{{.metadata.uid}}{{":"}}{{.metadata.resourceVersion}}') || exit 42
test "$rev" = '{revision}' || exit 41
kubectl --context="$ctx" --request-timeout=8s get --raw='/api/v1/namespaces/{namespace}/services/{scheme}:{service}:{port}/proxy{path}' || exit 43"#
        ))
    }
}
