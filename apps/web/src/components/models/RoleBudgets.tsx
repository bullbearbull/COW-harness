import { useCallback, useEffect, useRef } from "react";
import { useBoardRead } from "../../api/board-read";
import type { ApiClient } from "../../api/client";
import type { RoleBudgetView } from "../../api/usage";
import { BoardReadStatus } from "../BoardReadStatus";

function measure(value: number | null, unit: RoleBudgetView["unit"]): string {
  if (value === null) return "Unknown";
  const number = value.toLocaleString("en-US", { maximumFractionDigits: 6 });
  return unit === "usd" ? `USD ${number}` : `${number} tokens`;
}

export function RoleBudgets({ api, revision }: { api: ApiClient; revision: number }) {
  const load = useCallback((signal: AbortSignal) => api.roleBudgets(signal), [api]);
  const read = useBoardRead(load, revision);
  const reload = useRef(read.reload);
  useEffect(() => {
    reload.current = read.reload;
  }, [read.reload]);
  useEffect(() => {
    const timer = window.setInterval(() => reload.current(), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <section aria-label="Role budgets">
      <h2>Role budgets</h2>
      <BoardReadStatus read={read} label="role budgets" />
      {read.data?.length === 0 && <p>No role budgets configured.</p>}
      {read.data !== undefined && read.data.length > 0 && (
        <div className="table-scroll">
          <table aria-label="Role budget availability">
            <thead>
              <tr>
                <th scope="col">Role</th>
                <th scope="col">Known use</th>
                <th scope="col">Remaining</th>
                <th scope="col">Alert status</th>
              </tr>
            </thead>
            <tbody>
              {read.data.map((row) => (
                <tr key={row.role}>
                  <th scope="row">{row.role}</th>
                  <td>
                    {measure(row.used, row.unit)}
                    {row.unknownCalls > 0 && ` (${row.unknownCalls} calls with unknown usage)`}
                    {row.truncated && " (Partial usage: aggregation limit reached)"}
                  </td>
                  <td>{measure(row.remaining, row.unit)}</td>
                  <td>
                    {row.status === "below"
                      ? "Below threshold"
                      : row.status === "unknown"
                        ? "Unknown"
                        : row.status === "invalid_schedule"
                          ? "Invalid reset schedule"
                          : "Within budget"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
