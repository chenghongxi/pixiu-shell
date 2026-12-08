import { Database } from "lucide-react";

export function DatabasesPage() {
  return (
    <div className="databases-page">
      <div className="connection-empty">
        <Database />
        <p>数据库管理正在接入</p>
      </div>
    </div>
  );
}
