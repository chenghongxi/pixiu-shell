import { useEffect, useState } from "react";
import { Database, Terminal, TerminalSquare } from "lucide-react";

const examples = [
  {
    title: "远程主机 · SSH",
    icon: Terminal,
    language: "bash",
    content: (
      <>
        <b>$</b> ssh ops@web-01{"\n"}
        Welcome to Ubuntu 24.04 LTS{"\n"}
        <em>ops@web-01</em> ~ $ systemctl is-active nginx{"\n"}
        <em>active</em>
        {"\n"}
        <em>ops@web-01</em> ~ $ curl -I localhost{"\n"}
        HTTP/1.1 <em>200 OK</em>
        {"\n"}
        <em>ops@web-01</em> ~ $
      </>
    ),
  },
  {
    title: "数据库 · MySQL",
    icon: Database,
    language: "SQL",
    content: (
      <>
        <em>mysql&gt;</em> <b>SELECT</b> name, status{"\n"}
        {"    -> "}
        <b>FROM</b> services <b>LIMIT</b> 2;{"\n"}
        {"name   | status\n"}
        web-01 | <em>active</em>
        {"\n"}
        api-01 | <em>active</em>
        {"\n"}2 rows in set (0.01 sec){"\n"}
        <em>mysql&gt;</em>
      </>
    ),
  },
  {
    title: "本机终端 · PowerShell",
    icon: TerminalSquare,
    language: "PowerShell",
    content: (
      <>
        <em>PS C:\dev&gt;</em> <b>cd</b> pixiu-shell{"\n"}
        <em>PS C:\dev\pixiu-shell&gt;</em> <b>git</b> status -sb{"\n"}
        ## main...origin/main{"\n"}
        <em>PS C:\dev\pixiu-shell&gt;</em> <b>npm</b> run build{"\n"}
        vite building for production...{"\n"}
        <em>✓ built in 2.14s</em>
        {"\n"}
        <em>PS C:\dev\pixiu-shell&gt;</em>
      </>
    ),
  },
];

export function HomeSessionPreview() {
  const [index, setIndex] = useState(0);
  const [hovered, setHovered] = useState(false);
  const { title, icon: Icon, content, language } = examples[index];

  useEffect(() => {
    if (
      hovered ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    const timer = window.setTimeout(
      () => setIndex((index + 1) % examples.length),
      6000,
    );
    return () => window.clearTimeout(timer);
  }, [index, hovered]);

  return (
    <div
      className="home-example"
      role="region"
      aria-label="会话示例"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div className="example-header">
        <Icon />
        <span>{title}</span>
      </div>
      <pre className="example-output" key={title}>
        {content}
      </pre>
      <div className="example-footer">
        <div className="example-picker">
          {examples.map((item, i) => (
            <button
              key={item.title}
              title={item.title}
              aria-label={item.title}
              aria-pressed={i === index}
              onClick={() => setIndex(i)}
            />
          ))}
        </div>
        UTF-8 <span>{language}</span>
      </div>
    </div>
  );
}
