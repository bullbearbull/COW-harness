import { Effort, RoleId } from "@cow-harness/protocol";
import type { CatalogModel } from "../../api/models";

export const TARGETS = ["coordinator", "orchestrator", ...RoleId.options] as const;

export function ModelSelect({
  label,
  value,
  options,
  empty,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly string[];
  empty?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label>
      {label}
      <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        {empty !== undefined && <option value="">{empty}</option>}
        {options.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function EffortSelect({
  label,
  value,
  disabled,
  unsupported = false,
  onChange,
  empty = "None",
}: {
  label: string;
  value: Effort | null;
  disabled?: boolean;
  unsupported?: boolean;
  onChange: (value: Effort | null) => void;
  empty?: string;
}) {
  return (
    <label>
      {label}
      <select
        value={unsupported ? "" : (value ?? "")}
        disabled={disabled || unsupported}
        onChange={(event) => {
          const parsed = Effort.safeParse(event.target.value);
          onChange(parsed.success ? parsed.data : null);
        }}
      >
        <option value="">{unsupported ? "Not supported" : empty}</option>
        {!unsupported &&
          Effort.options.map((effort) => (
            <option key={effort} value={effort}>
              {effort}
            </option>
          ))}
      </select>
    </label>
  );
}

export function modelNames(catalog: readonly CatalogModel[]) {
  return catalog.filter(({ available }) => available !== false).map(({ name }) => name);
}
