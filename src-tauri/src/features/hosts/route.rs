use super::LocalHost;
use anyhow::{Context, Result, ensure};
use std::collections::HashSet;
use uuid::Uuid;

pub(super) fn dependents(id: Uuid, hosts: &[LocalHost]) -> Vec<Uuid> {
    let mut affected = HashSet::from([id]);
    loop {
        let count = affected.len();
        for host in hosts {
            if host.jump_hosts.iter().any(|id| affected.contains(id)) {
                if let Some(id) = host.id {
                    affected.insert(id);
                }
            }
        }
        if affected.len() == count {
            return affected.into_iter().collect();
        }
    }
}

pub(super) fn resolve(mut host: LocalHost, hosts: &[LocalHost]) -> Result<LocalHost> {
    let mut active = HashSet::new();
    let mut seen = HashSet::new();
    let mut chain = Vec::new();
    if let Some(id) = host.id {
        active.insert(id);
    }
    expand(&host, hosts, &mut active, &mut seen, &mut chain)?;
    for routed in chain.iter().chain(std::iter::once(&host)) {
        let mut previous = None;
        for id in &routed.jump_hosts {
            let index = chain
                .iter()
                .position(|hop| hop.id == Some(*id))
                .context("SSH 跳板解析失败")?;
            ensure!(
                previous.is_none_or(|previous| index > previous),
                "{} 的跳板顺序与已有主机的跳板配置冲突",
                routed.name
            );
            previous = Some(index);
        }
    }
    for hop in chain.iter().skip(1).chain(std::iter::once(&host)) {
        ensure!(
            chain.is_empty() || hop.proxy.is_none(),
            "使用 SSH 跳板时，网络代理只能配置在第一跳（{}）",
            hop.name
        );
    }
    host.jump_chain = chain;
    Ok(host)
}

fn expand(
    host: &LocalHost,
    hosts: &[LocalHost],
    active: &mut HashSet<Uuid>,
    seen: &mut HashSet<Uuid>,
    chain: &mut Vec<LocalHost>,
) -> Result<()> {
    host.validate()?;
    for id in &host.jump_hosts {
        ensure!(active.insert(*id), "SSH 跳板存在循环引用：{}", host.name);
        let hop = hosts
            .iter()
            .find(|item| item.id == Some(*id))
            .with_context(|| format!("{} 引用的 SSH 跳板不存在，请重新选择", host.name))?;
        if !seen.contains(id) {
            ensure!(active.len() <= 9, "SSH 跳板链最多支持 8 跳");
            expand(hop, hosts, active, seen, chain)?;
            ensure!(chain.len() < 8, "SSH 跳板链最多支持 8 跳");
            let mut hop = hop.clone();
            hop.jump_chain.clear();
            chain.push(hop);
            seen.insert(*id);
        }
        active.remove(id);
    }
    Ok(())
}
