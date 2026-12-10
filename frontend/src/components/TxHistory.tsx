import { txExplorerUrl } from "../config";
import type { TxRecord } from "../wallet";
import { Copyable } from "./Copyable";

interface TxHistoryProps {
  records: TxRecord[];
}

export function TxHistory({ records }: TxHistoryProps) {
  if (records.length === 0) return null;
  return (
    <section className="card">
      <h2>Transactions this session</h2>
      <ul className="tx-list">
        {records.map((record) => (
          <li key={record.hash} className="tx-item">
            <div className="tx-main">
              <span className="tx-label">{record.label}</span>
              <Copyable value={record.hash} href={txExplorerUrl(record.hash)} head={12} tail={6} />
            </div>
            <span className={`badge badge-${record.status}`}>
              {record.status === "confirmed"
                ? "Confirmed"
                : record.status === "pending"
                  ? "Pending…"
                  : "Submitted (check explorer)"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
