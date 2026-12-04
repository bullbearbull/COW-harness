import type { CatalogModel } from "../../api/models";

export function PlanNotice({ model }: { model: Pick<CatalogModel, "plan" | "unavailableReason"> }) {
  if (model.plan === undefined) return null;
  const terms = URL.parse(model.plan.termsURL);
  const label = "구독 플랜 · 약관 확인 필요";
  return (
    <span>
      {terms?.protocol === "https:" ? (
        <a href={terms.href} rel="noreferrer" target="_blank">
          {label}
        </a>
      ) : (
        label
      )}
      {model.unavailableReason === "plan_preset_disabled" && " (플랜 프리셋이 활성화되지 않음)"}
      {model.unavailableReason === "missing_api_key" && " (Key not configured)"} 활성화는 공급자
      허가를 대신하지 않으며, 사용 책임은 운영자에게 있습니다.
      {model.unavailableReason === "plan_preset_disabled" && (
        <>
          {" "}
          서버의 <code>COW_PLAN_PRESETS_ENABLED</code> 목록에 <code>{model.plan.id}</code>를
          추가하고 재시작하세요.
        </>
      )}
      {model.unavailableReason === "missing_api_key" &&
        " 해당 플랜 전용 키 환경변수를 서버에 설정하고 재시작하세요."}
    </span>
  );
}
