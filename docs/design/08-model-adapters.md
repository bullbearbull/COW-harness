# 모델 공급자 어댑터

모델 카탈로그는 역할에 배정하는 이름과 공급자 모델 id를 구분한다. 어댑터는 사용하는 프로토콜, 기본 API 주소, 인증에 필요한 환경 변수 이름, 지원 기능을 정한다. 모든 로컬 어댑터는 OpenAI 호환 Chat Completions를 사용하고 Anthropic 어댑터는 Messages API를 사용한다. 일반 `openai-compatible` 어댑터는 서버마다 달라지는 기능을 기본으로 가정하지 않는다. 모델 목록 API는 주소와 경로를 조합해 `data[].id`를 읽으며, Anthropic은 [공식 모델 목록 API](https://platform.claude.com/docs/en/api/models/list)의 버전 헤더를 사용한다.

## 로컬 서버

주소는 엔진이 접속하는 기본 주소다. 도구 사용, JSON 스키마, 추론 단계 지원은 서버 버전, 선택한 모델과 템플릿에 따라 달라진다.

| 어댑터 | 기본 `baseURL` | 생성 / 목록 경로 | 툴 호출과 켜는 법 | `reasoning_effort` | 구조화 출력 / 스트리밍 |
| --- | --- | --- | --- | --- | --- |
| Ollama (`ollama`) | `http://localhost:11434/v1` | `/v1/chat/completions` / `/v1/models` | 도구 호출 모델을 내려받고 요청에 `tools`를 보낸다. [도구 호출](https://docs.ollama.com/capabilities/tool-calling) | 지원. 가능한 값과 기본값은 모델의 `/api/show` 응답으로 확인한다. | 둘 다 지원. [호환 API](https://docs.ollama.com/api/openai-compatibility) |
| llama.cpp (`llamacpp`) | `http://localhost:9931/v1` | `/v1/chat/completions` / `/v1/models` | `--jinja`와 도구 호출에 맞는 템플릿을 사용한다. 필요하면 `--chat-template-file`로 지정한다. | 지원. 유효한 값은 템플릿마다 다르다. | 둘 다 지원. [서버 README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) |
| vLLM (`vllm`) | `http://localhost:8000/v1` | `/v1/chat/completions` / `/v1/models` | 자동 선택에는 `--enable-auto-tool-choice`, 모델에 맞는 `--tool-call-parser` 및 호환 템플릿을 사용한다. [도구 호출](https://docs.vllm.ai/en/latest/features/tool_calling/) | 지원. 모델과 템플릿에 따라 동작하며 `--reasoning-effort-map`으로 단계 이름을 바꿀 수 있다. [서버 옵션](https://docs.vllm.ai/en/latest/cli/serve/) | 둘 다 지원. [온라인 서빙](https://docs.vllm.ai/en/latest/serving/online_serving/), [구조화 출력](https://docs.vllm.ai/en/latest/features/structured_outputs/) |
| LM Studio (`lmstudio`) | `http://localhost:1234/v1` | `/v1/chat/completions` / `/v1/models` | 개발자 탭에서 서버를 시작하고 도구 호출이 가능한 모델에 `tools`를 전달한다. [도구 호출](https://lmstudio.ai/docs/developer/openai-compat/tools) | Chat Completions 공식 문서에는 명시되지 않아 기본으로 보내지 않는다. [Responses](https://lmstudio.ai/docs/developer/openai-compat/responses)의 `reasoning.effort`는 별개다. | 둘 다 지원. [Chat Completions](https://lmstudio.ai/docs/developer/openai-compat/chat-completions), [구조화 출력](https://lmstudio.ai/docs/developer/openai-compat/structured-output), [목록](https://lmstudio.ai/docs/developer/openai-compat/models) |
| MLX LM (`mlx`) | `http://localhost:8080/v1` | `/v1/chat/completions` / `/v1/models` | `mlx_lm.server`에 호환 모델을 올리고 `tools`를 전달한다. 토크나이저에 도구 호출 파서가 있어야 한다. [서버 구현](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/server.py) | API에서 문서화되지 않아 기본으로 보내지 않는다. | JSON 스키마는 문서화되지 않았다. 스트리밍은 지원한다. [서버 문서](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/SERVER.md) |
| SGLang (`sglang`) | `http://localhost:30000/v1` | `/v1/chat/completions` / `/v1/models` | 모델에 맞는 `--tool-call-parser`로 서버를 시작한다. [도구 호출](https://docs.sglang.io/docs/advanced_features/tool_parser) | 모델별 `--reasoning-parser`는 서버에서 지정하며 COW는 `reasoning_effort`를 기본으로 보내지 않는다. [추론 파서](https://docs.sglang.io/docs/advanced_features/separate_reasoning) | 둘 다 지원. [구조화 출력](https://docs.sglang.io/docs/advanced_features/structured_outputs), [Chat Completions](https://docs.sglang.io/docs/basic_usage/openai_api_completions) |

llama.cpp의 최신 공식 서버 기본 포트는 `9931`이다. 예전 빌드나 문서의 Docker 예시처럼 다른 포트로 띄운 서버는 `baseURL`을 직접 지정한다. 추론 단계를 지원하지 않는 특정 모델은 설정에서 `effort: false`로 끌 수 있다. LM Studio나 MLX LM의 Chat Completions 호환 경로에서는 공식 문서에 없는 옵션을 기본값으로 켜지 않는다. 로컬 서버에 접속하기 위해 인증 없는 포트를 외부에 공개할 필요는 없다.

## 국제 종량제 공급자

하나의 공급자에 OpenAI Chat과 Anthropic Messages 프리셋을 명시적으로 고른다. 장애나 미지원에 다른 프로토콜·리전으로 자동 전환하지 않는다. 아래는 실제 HTTP 경로다. SDK의 주소에는 최종 `/chat/completions` 또는 `/messages`를 넣지 않는다.

| 공급자 / 프리셋 | 국제 종량제 주소 | 인증 및 키 환경 변수 | 모델 목록 |
| --- | --- | --- | --- |
| Z.AI `zai`, `zai-anthropic` | `https://api.z.ai/api/paas/v4/chat/completions`, `https://api.z.ai/api/anthropic/v1/messages` | 둘 다 Bearer, `ZAI_API_KEY` | 공식 REST 명세에 없어 호출하지 않는다. [Chat](https://docs.z.ai/api-reference/llm/chat-completion) · [Messages 호환 주소와 인증](https://docs.z.ai/devpack/tool/claude) · [Standard 키 안내](https://docs.z.ai/devpack/notice/api-key-management) |
| MiniMax `minimax`, `minimax-anthropic` | `https://api.minimax.io/v1/chat/completions`, `https://api.minimax.io/anthropic/v1/messages` | 생성은 둘 다 Bearer, `MINIMAX_API_KEY` | [`/v1/models`](https://platform.minimax.io/docs/api-reference/models/openai/list-models)는 Bearer. [`/anthropic/v1/models`](https://platform.minimax.io/docs/api-reference/models/anthropic/list-models)는 `x-api-key`, `last_id`를 다음 `after_id`로 전달한다. [Chat](https://platform.minimax.io/docs/api-reference/text-chat-openai) · [Messages](https://platform.minimax.io/docs/api-reference/text-chat-anthropic) |
| StepFun `stepfun`, `stepfun-anthropic` | `https://api.stepfun.ai/v1/chat/completions`, `https://api.stepfun.ai/v1/messages` | 둘 다 Bearer, `STEPFUN_API_KEY` | [`/v1/models`](https://platform.stepfun.ai/docs/en/api-reference/models/list)는 Bearer로 `stepfun`에서만 조회한다. Messages 전용 목록은 명세에 없다. [Chat](https://platform.stepfun.ai/docs/en/api-reference/chat/chat-completion-create) · [Messages](https://platform.stepfun.ai/docs/en/api-reference/chat/messages-create) |
| QwenCloud `qwencloud`, `qwencloud-anthropic` | `https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1/chat/completions`, `https://ap-southeast-1.maas.qwencloudapi.com/apps/anthropic/v1/messages` | 싱가포르 키 `QWENCLOUD_API_KEY`, Chat은 Bearer, Messages는 `x-api-key` | [Chat](https://docs.qwencloud.com/developer-guides/clients-and-developer-tools/deepseek-harness)과 [Messages](https://docs.qwencloud.com/api-reference/chat/anthropic) 모두 목록 API를 제공하지 않는다. [리전과 PAYGO 주소](https://docs.qwencloud.com/developer-guides/getting-started/regions) |

표에 있는 키 환경 변수에는 공급자가 발급한 **Standard/PAYGO 키만** 넣는다. 같은 주소에서 다른 과금 방식을 받을 수 있는 MiniMax와 Z.AI Messages도 있다. COW는 주소와 변수 이름을 고정할 뿐, 키의 접두사나 문자열로 종류·과금 방식을 추정하거나 검증하지 않는다. 아래 구독 플랜 설정은 종량제와 별개다. 두 종류 모두 중국 본토 주소를 제공하지 않는다.

### 모델별 기능과 추론 단계

도구는 두 프로토콜의 표준 함수 호출과 결과 메시지를 사용한다. 여러 호출에는 각각의 호출 ID를 보존하고 결과를 이어 보낸다. 이는 공급자가 지원하는 모델의 기능이다. 모든 모델이 동시에 여러 호출을 생성한다는 보장은 없으며, MiniMax Messages의 명시적 도구 선택은 `auto`만 받는다. 각 프리셋은 SDK에서 스트리밍할 수 있지만 엔진의 기본 턴은 기존과 동일하게 단계가 끝난 뒤 기록한다.

표의 단계는 COW 순서인 **low / medium / high / max**로 표시한다. 목록에 없는 모델·프로토콜에서는 자동으로 추론 설정을 보내지 않고 지원하지 않는 것으로 표시한다. 문서에 없는 설정이 공급자 기본값으로 전송되지 않으며, 지원되는 단계를 `effort: false`로 끌 수 있다.

| 공급자 | Chat `reasoning_effort` / Messages `output_config.effort` | 구조화 출력 |
| --- | --- | --- |
| Z.AI | Chat: `glm-5.4`, `glm-5.3`, `glm-5.3-flash`는 low / high / high / max. Messages: 지원 단계의 공식 계약이 없어 미전송. [추론](https://docs.z.ai/guides/capabilities/thinking-mode) | 위 GLM 모델의 Chat `json_object`만 사용한다. 엄격한 `json_schema`나 Messages의 출력 형식은 넣지 않는다. [JSON](https://docs.z.ai/guides/capabilities/struct-output) |
| MiniMax | 양쪽: `MiniMax-M4`, `MiniMax-M3.1-Flash`는 low / medium / high / max. Chat의 문서화된 `reasoning_split`으로 해당 계열의 추론을 본문과 분리한다. | 양쪽 최종 출력 스키마 명세가 없어 사용하지 않는다. |
| StepFun | 양쪽: `step-5`는 low / medium / high / max. `step-5-preview`, `step-3.7-flash`는 low / medium / high / high. `step-3.5-flash-2603`은 low / high / high / high. `step-3.5-flash`는 미전송. Chat에는 지원 계열의 문서화된 `deepseek-style` 추론 응답을 사용한다. | 다섯 모델의 Chat에서 `json_object`, `json_schema`를 사용한다. Messages에는 최종 출력 스키마 명세가 없다. [JSON 모드 및 스키마](https://platform.stepfun.ai/docs/en/guides/developer/json-mode) |
| QwenCloud | `qwen4-max`는 low / high / high / xhigh, `qwen3.8-max`·`qwen3.8-flash`는 low / medium / xhigh / xhigh. Kimi·GLM·DeepSeek는 지원이 명시된 ID와 해당 프로토콜의 단계로 변환한다. `thinking_budget`을 동시에 보내지 않는다. [Chat 단계와 예외](https://docs.qwencloud.com/api-reference/chat/openai-chat) · [Messages 단계와 예외](https://docs.qwencloud.com/api-reference/chat/anthropic) | 공개 명세에 있는 모델만 Chat `response_format` 또는 Messages `output_config.format`을 사용한다. Messages에서 문서화된 엄격 스키마만 켜며, 비엄격 대체 동작에 의존하지 않는다. [Chat 구조화 출력](https://docs.qwencloud.com/developer-guides/text-generation/structured-output) · [Messages 구조화 출력](https://docs.qwencloud.com/api-reference/chat/anthropic) |

스키마 미지원 응답을 스키마를 강제할 수 있는 응답으로 취급하지 않는다. JSON Object 모드에서는 형식을 요청하고, 스키마가 지정된 경우 JSON Schema를 지시문에 넣는다. 이는 필드를 강제하지 않으므로 검증은 클라이언트 역할이다. Messages에서 앱이 출력 한도를 따로 요청하지 않으면 SDK가 낯선 모델에 적용하는 기본값 4,096 토큰을 사용한다. 이 값은 공급자의 최대 모델 한도가 아니다.

### 사용량과 오류

Chat은 입력·출력 토큰을 기록하고, 일반적인 `prompt_tokens_details.cached_tokens`와 StepFun의 별도 `usage.cached_tokens`를 구분하여 읽는다. Messages는 제공된 `cache_read_input_tokens`와 `cache_creation_input_tokens`를 사용한다. 이것은 실제 요청의 토큰 통계이며 잔액·요금이나 구독 할당량 추정치가 아니다.

| 공급자 | 인증 실패 (`auth`) | 호출률 (`rate_limit`) | 잔액·할당량 / 문맥 길이 (`request`) |
| --- | --- | --- | --- |
| Z.AI | HTTP 401/403 및 인증 코드 | `1302` | `1113`은 HTTP 429여도 잔액 부족, `1308`·`1310`은 사용 한도, `1261`은 입력 초과. [공식 오류표](https://docs.z.ai/api-reference/api-code) |
| MiniMax | HTTP 401/403 또는 `1004`·`2049` | HTTP 429 및 `1002`·`1039` 등 | `1008`·`2053`은 잔액·크레딧. `base_resp.status_code`는 HTTP 200에서도 확인한다. 입력 문맥 길이 전용 코드는 공개 오류표에 없다. [공식 오류표](https://platform.minimax.io/docs/api-reference/errorcode) |
| StepFun | HTTP 401 | HTTP 429 | HTTP 402는 잔액 부족. 입력 문맥 길이 전용 코드는 공개 오류표에 없어 일반 400 오류와 구분하지 않는다. 출력 잘림은 완료 이유로만 확인한다. [공식 오류표](https://platform.stepfun.ai/docs/en/api-reference/error-codes) |
| QwenCloud | HTTP 401/403, `InvalidApiKey`·`invalid_api_key` | HTTP 429, `Throttling.RateQuota`·`Throttling.AllocationQuota` | `Arrearage`·`isv.OUT_OF_SERVICE`는 잔액 문제, `insufficient_quota`는 사용 한도, `context_length_exceeded`는 입력 초과. [공식 오류표](https://docs.qwencloud.com/api-reference/preparation/error-messages) |

키가 없으면 환경 변수 이름만 알려주고 요청하지 않는다. 모델 목록 조회와 생성에서 분류된 오류는 실제 HTTP 상태와 정리된 안내 문구를 남긴다. 응답 본문이 64 KiB를 넘으면 별도 분류를 건너뛰고 원래 응답을 그대로 처리한다. 잔액·할당량·입력 문제는 자동 재시도하지 않는다. 키나 공급자의 원문 오류 본문을 정규화된 오류에 실어 보내지 않는다. 스트리밍 도중에는 공급자가 보고한 완료 이유를 사용하며 HTTP 오류 코드가 없는 이벤트에 잔액·한도 상태를 추정하지 않는다.

## 구독 플랜 사용 시 주의

아래 값은 국제 서비스의 문서상 주소와 모델이다. 한국에서 특정 계정으로 가입·호출할 수 있다고 확인한 것은 아니다. 플랜은 서버에서 기본적으로 사용할 수 없으며 키만 넣는 것으로 허용되지 않는다. 공급자가 **해당 서버 사용 방식을 명시적으로 허용**한 경우에만 운영자가 `COW_PLAN_PRESETS_ENABLED`에 해당 프리셋 기본 id를 넣는다. 이 변수는 공급자 허가를 대체하지 않는다. 약관 준수와 사용 책임은 운영자에게 있다. 예: `COW_PLAN_PRESETS_ENABLED=zai-coding-plan,minimax-m-plan`. 서버를 재시작해야 적용된다. 알 수 없는 ID, `-anthropic` 접미사, 비어 있지 않은 목록의 빈 항목이 있으면 시작을 거부한다. 서버는 활성화된 플랜마다 경고를 한 번 남긴다. 꺼진 모델 호출은 네트워크 요청 전에 `plan_preset_disabled`로 거부한다. **무인 서버·자동화·공용 서비스에는 종량제(PAYGO)를 권장한다.**

표는 SDK Base URL이다. Chat은 `/chat/completions`, Messages는 `/messages`를 붙인다. 모든 기본 id에는 같은 구독 키를 쓰는 `-anthropic` 변형이 있다. 주소와 키 변수 이름은 바꿀 수 없다.

| 프리셋 | Chat / Messages Base URL | 구독 키와 채팅 모델 | 사용량과 오류 |
| --- | --- | --- | --- |
| `zai-coding-plan` | `https://api.z.ai/api/coding/paas/v4` / `https://api.z.ai/api/anthropic/v1` | `ZAI_CODING_PLAN_API_KEY`. `glm-5.4`, `glm-5.3`, `glm-5.3-flash`. [키와 주소](https://docs.z.ai/devpack/notice/api-key-management) | [5시간·주간](https://docs.z.ai/devpack/overview). [오류표](https://docs.z.ai/api-reference/api-code)의 알려진 HTTP 429 사용 한도 코드만 `plan_quota`로 분류한다. 시간대가 명시된 리셋 시각만 보존한다. |
| `qwen-token-plan` | `https://token-plan.maas.qwencloudapi.com/compatible-mode/v1` / `https://token-plan.maas.qwencloudapi.com/apps/anthropic/v1` | 싱가포르 전용 `QWENCLOUD_TOKEN_PLAN_API_KEY`, 공급자의 `sk-sp-` 접두사를 검사한다. [공식 Individual 목록](https://docs.qwencloud.com/token-plan/personal/token-plan-personal-overview)의 고정 채팅 모델 일부만 지원한다. 자동 라우팅 `auto`, Team 전용 추가 모델, 미디어는 제외한다. [키](https://docs.qwencloud.com/api-reference/preparation/api-key) · [연결](https://docs.qwencloud.com/developer-guides/clients-and-developer-tools/other-tools) | [월간 Credits](https://docs.qwencloud.com/token-plan/token-plan-usage-quota). [FAQ](https://docs.qwencloud.com/token-plan/token-plan-faq)의 HTTP 429 `insufficient_quota`만 플랜 소진으로 분류한다. |
| `stepfun-step-plan` | 두 프로토콜 모두 `https://api.stepfun.ai/step_plan/v1` | `STEPFUN_PLAN_API_KEY`, `step-5`, `step-5-preview`, `step-3.7-flash`, `step-3.5-flash`, `step-3.5-flash-2603`. Claude Code에 설정하는 원문 주소와 COW SDK Base의 `/v1` 차이에 주의한다. [연결](https://platform.stepfun.ai/docs/en/step-plan/quick-start) | [월간 Credits](https://platform.stepfun.ai/docs/en/step-plan/overview). [공개 오류표](https://platform.stepfun.ai/docs/en/api-reference/error-codes)의 일반 HTTP 402/429만으로 플랜 소진이나 리셋을 추정하지 않는다. |
| `minimax-m-plan` | `https://api.minimax.io/v1` / `https://api.minimax.io/anthropic/v1` | `MINIMAX_M_PLAN_API_KEY`, `MiniMax-M4`, `MiniMax-M3.1-Flash`. 종량제와 주소는 같고 키 종류로 과금이 갈린다. [연결](https://platform.minimax.io/docs/m-plan/quickstart) · [플랜 FAQ](https://platform.minimax.io/docs/m-plan/faq) | [주간 및 해당 모델·등급의 5시간](https://platform.minimax.io/docs/m-plan/usage-rules). [오류표](https://platform.minimax.io/docs/api-reference/errorcode)의 `2056`·`2067`은 플랜 소진이며 호출률 제한과 구분한다. |

- [Z.AI 약관 §4](https://docs.z.ai/legal-agreement/subscription-terms): “unless you have entered into a separate written agreement”라고 명시한다. 미승인 자체 앱·봇·서버가 구독 모델을 직접 호출할 수 있다는 뜻이 아니다.
- [QwenCloud 사용 정책](https://docs.qwencloud.com/token-plan/token-plan-permissions-and-usage): “must not be used for automation scripts, custom application backends, or any non-interactive batch call scenarios.” 일반 토큰 플랜 구매나 SDK 호환은 예외가 아니다.
- [StepFun 약관 §3](https://platform.stepfun.ai/docs/en/step-plan/paid-service-agreement#3-use-of-the-services): “that we support or explicitly state as compatible”인 접근만 허용한다. COW의 단독 서버 사용이 포함된다고 가정하지 않는다.
- [MiniMax M Plan FAQ](https://platform.minimax.io/docs/m-plan/faq)와 [플랫폼 약관](https://platform.minimax.io/protocol/terms-of-service): “Pay-as-you-go is recommended for production use.” 개인 개발용 구독과 프로덕션 호출을 구분한다.

도구 호출, 스트리밍, 모델별 추론 단계는 위의 검증된 호환 경로를 사용한다. Z.AI Messages의 추론 강도와 명시적 도구 선택, MiniMax의 최종 출력 스키마, StepFun Messages의 최종 출력 스키마는 계약이 없어서 보내지 않는다. SDK가 제공하는 기능을 각 플랜이 실서비스에서 보장한다는 뜻은 아니다. Z.AI와 MiniMax의 키 유형은 문자열만 보고 판별할 수 없으므로 공급자 콘솔에서 확인한다. Z.AI는 전용 Coding Plan 키를 사용해야 한다. [키 관리 안내](https://docs.z.ai/devpack/notice/api-key-management)에 따르면 새 Standard 키는 Coding Plan 주소에서도 종량제로 과금될 수 있다. COW는 키의 과금 유형을 확인할 수 없다. 플랜 한도 소진은 자동 재시도하거나 PAYGO에 자동으로 넘기지 않는다. 남은 크레딧을 토큰 수에서 추정하지 않는다.

`pnpm --filter @cow-harness/server plans:check --json`은 플랜 id, 문서상 주소, 모델, 키 변수 이름을 오프라인으로 출력한다. 계정 권한·잔량·네트워크 접속이나 한국 사용 가능성을 검사하지 않는다. 테스트는 합성 응답만 사용한다.

## 설정과 비밀값

`COW_MODELS`의 항목에는 어댑터 id, 모델 id, 필요한 경우 API 주소와 환경 변수 **이름**만 둔다. 실제 값은 서버 시작 시 지정한 환경 변수에서 한 번 읽는다. 키는 DB나 저장소에 두지 않으며, 모델 목록이나 오류에도 싣지 않는다. 일반 OpenAI 호환 어댑터는 `baseURL`과 `apiKeyEnv`를 지정한다. 로컬 프리셋에 `apiKeyEnv`를 설정하지 않았을 때만 키 없이 요청한다. 변수 이름을 지정했지만 값이 없거나 공백이면 COW 서버는 시작하되 해당 모델을 `missing_api_key`로 표시한다. 그 모델의 생성이나 목록 확인은 네트워크 요청 전에 중단한다. 키를 환경 변수에 넣고 COW 서버를 다시 시작하면 사용할 수 있다.

```json
{
  "local-chat": { "adapter": "ollama", "modelId": "local-tool-model" },
  "lan-chat": {
    "adapter": "sglang",
    "modelId": "local-tool-model",
    "baseURL": "https://models.lan.example.test/v1",
    "apiKeyEnv": "LAN_MODEL_KEY"
  },
  "paygo-chat": { "adapter": "qwencloud", "modelId": "qwen4-max" },
  "hosted-chat": {
    "adapter": "openai-compatible",
    "modelId": "hosted-model",
    "baseURL": "https://models.example.test/v1",
    "apiKeyEnv": "HOSTED_MODEL_KEY"
  }
}
```

키를 쓰는 로컬 모델의 origin이 프리셋 기본값과 다르면 해당 키 변수에 그 origin을 반드시 승인해야 한다. 위 예시의 LAN 및 일반 호환 서버에 적용할 환경 설정은 다음과 같다. 키 값은 별도 서버 환경 변수에 둔다.

```sh
export COW_PROVIDER_KEY_ORIGINS='{"LAN_MODEL_KEY":["https://models.lan.example.test"],"HOSTED_MODEL_KEY":["https://models.example.test"]}'
```

기존의 `provider` 및 `model` 방식과 키 없이 접속하는 로컬 설정은 유지한다. 다만 이전 설정의 인라인 `apiKey`는 더 이상 받지 않는다. 시작할 때 그 값을 표시하지 않고 `apiKeyEnv`로 옮기라는 오류를 낸다. Anthropic의 기본 변수 이름은 `ANTHROPIC_API_KEY`다.

지정한 변수 이름이 유효하지만 값이 비어 있으면 서버는 시작되고 해당
모델만 사용 불가로 표시된다. 설정 화면에는 환경 변수 이름과 유무만
나온다. 변수 값을 설정하고 서버를 다시 시작하기 전까지 그 모델의 생성,
스트리밍, 목록 조회는 네트워크에 나가기 전에 거절된다. 형식이 잘못된
모델 설정이나 금지된 변수 이름은 여전히 서버 시작을 막는다. 모델 목록 조회에
환경 변수의 인증 값을 기본 허용하는 곳은 프리셋의 공식 origin뿐이다.
환경 키를 다른 origin으로 보내려면 해당 변수의 `COW_PROVIDER_KEY_ORIGINS`
승인이 필요하다. 고정 프리셋 주소를 변경할 수는 없다.

인증을 켠 LAN 서버에 키를 보낼 때는 HTTPS 주소를 사용한다. 키를 보내는 모델 목록 조회와 생성 요청은 HTTPS 또는 루프백 HTTP만 허용하므로 내부망 주소라도 평문 HTTP로는 키를 보낼 수 없다. 로컬 서버 요청은 키를 보내는 경우와 보내지 않는 경우 모두 리디렉션을 따라가지 않는다. `apiKeyEnv`는 `COW_OWNER_TOKEN`이나 `COW_RUNNER_TOKEN` 등 서버 설정에 등록된 내부 비밀 변수 이름을 참조할 수 없다.

[SGLang](https://docs.sglang.io/docs/advanced_features/server_arguments), [vLLM](https://docs.vllm.ai/en/latest/usage/security/)과 [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)는 서버의 `--api-key` 옵션을 지원한다. COW는 지정된 키를 OpenAI 호환 API의 Bearer 헤더로 보낸다. 이 옵션의 인증 범위는 서버마다 다르므로 키만으로 서버 전체가 보호된다고 가정하지 않는다.

## 로컬 서버 수동 확인

로컬 추론 서버를 먼저 실행하고, 모델 카탈로그와 필요한 키를 현재 셸의 환경 변수에 둔 뒤 저장소 루트에서 다음 명령을 실행한다. COW 서버는 켜 둘 필요가 없으며, COW 서버 시작이나 일반 요청 때는 이 검사를 자동으로 실행하지 않는다.

```sh
pnpm --filter @cow-harness/server local:probe
pnpm --filter @cow-harness/server local:probe --capabilities --json
```

기본 호출은 로컬 프리셋의 `GET /v1/models`에만 접속해 HTTP 응답과 모델 ID가 목록에 있는지 확인한다. 지정한 키 값이 없으면 접속하지 않고 `missing_api_key`를 표시한다. 해당 모델의 주소가 키 전송 또는 origin 정책에 위배되면 `key_transport` 또는 `key_origin`을 해당 행에만 표시하며 나머지 모델은 계속 확인한다. 승인 목록 자체가 잘못된 경우에는 확인을 시작하지 않는다. 목록에 있다고 해서 모델 가중치가 이미 메모리에 올라와 있다는 뜻은 아니다. `--capabilities`를 붙이면 목록에 있는 모델마다 짧은 도구 호출 및 JSON 스키마 요청을 각각 한 번 보낸다. 도구를 실행하지 않으며, 응답에서 예상 형식이 확인되지 않으면 `not_observed`로 표시한다. 각 요청은 5초 및 응답 128 KiB로 제한되며 리디렉션을 따라가지 않는다. 키, 주소, 응답 원문은 출력하지 않는다. 기본 출력은 표이며 `--json`은 기계 판독용으로 같은 결과를 출력한다. 확인 항목에 실패하면 종료 코드는 1, 설정 또는 명령 오류는 2다.

## 모델 화면

현재 방식은 Coordinator의 배정 모델에서 계산한다. 카탈로그에서 로컬
서빙으로 표시된 모델이면 ‘Coordinator 전용 소형 모델’, 그 외에는 ‘순수
하네스’다. 모델 화면에서 전환할 때는 각각 사용 가능한 로컬·일반 모델을
고르고 Coordinator 배정만 저장한다. 방식 자체를 따로 저장하지 않으며
Orchestrator와 Worker 배정은 바꾸지 않는다.

공급자 목록에는 로컬·종량제·구독 플랜 어댑터를 구분해 표시한다. 화면의 로컬 주소는
프로토콜·호스트·포트만 표시하고 요청 경로와 인증 정보는 표시하지 않는다.
공급자·주소 변경은 서버의 `COW_MODELS`에서 하고, 자격 증명의 실제 값은
표시하거나 입력받지 않는다. 구독 플랜에는 서버의 프리셋 활성화 여부와 약관 안내를 표시한다.

## 사용량과 프로젝트 예산 (구현 예정)

예산은 공급자의 선불 잔액이나 구독 할당량과 별개다. 프로젝트 원장은 모델 커넥터가 확정한 `model.turn`만 호출 식별자로 한 번 반영하고, 주기와 단위에 맞춰 합산한다. 토큰 예산은 확정 토큰을, 비용 예산은 확정 비용만 센다. 비용이 없는 호출은 0원으로 처리하지 않고 미상 건수로 따로 표시한다. 토큰이 확인된 호출은 비용이 미상이더라도 토큰 예산에 포함한다. 사용량을 알 수 없는 중단 호출 역시 확정 합계에 추정치로 더하지 않는다.

화면 조회는 현재처럼 최대 2,048건을 보여 줄 수 있다. 그보다 많은 경우 화면은 부분 결과임을 표시한다. 별도의 영속 누적 원장이 전체 주기의 완전성을 입증하는 경우에만 화면 조회 한도와 관계없이 예산을 확정 판정한다. 원장 누락이나 비용 미상이 있어 부분 합계만 있다면 이를 하한으로 표시하고 정확한 잔량·예측·상향액을 확정하지 않는다. 별도 데이터 불완전 안내는 예산 임계치 알림으로 세지 않는다. 하한만으로 최대 임계치가 입증된 경우의 중단 정책은 [Worker 어댑터 6절](04-worker-adapter.md#6-감시와-한도)의 소유자 확인 항목으로 남긴다.

## 검증 범위

`fixtures/providers/`의 JSON은 문서의 응답 형식을 본떠 만든 예시다. 테스트는 가짜 응답으로 단일·복수 도구 호출과 결과 연결, 스트리밍 조각과 캐시 사용량, 단계·형식의 전송 또는 생략, 오류 구분과 모델 목록을 확인한다. 실제 서버의 모델별 도구 품질, 추론 동작, 스트리밍 호환성과 인증 성공은 이 테스트로 확인하지 않는다. 로컬 서빙 수동 확인 명령은 루프백 모의 서버로 검증하며, 실제 로컬 서버의 연결과 모델별 응답은 사용자가 직접 실행해 확인한다. 실제 키를 쓰는 원격 연결 확인은 아래 라이브 명령으로 분리한다.

호환성 매트릭스는 구독 플랜 프로토콜 8종을 포함한 24개 프리셋의 대표 모델로 어댑터를 직접 호출하고, 합성 HTTP 요청·응답으로 지원, 하향 변환, 미지원을 구분한다. 일반 OpenAI 호환, MLX, Z.AI Chat의 스키마 요청은 `json_object`로 내려간다. Z.AI Chat의 하향 처리에서는 시스템 지시문에 요청한 JSON Schema를 전달하되, 공급자에 엄격한 스키마 검증을 요청하지 않는다. 일반 OpenAI 호환, LM Studio, MLX, Z.AI Messages에서 지원하지 않는 추론 단계는 전송하지 않는다. Z.AI Messages, MiniMax의 두 프로토콜, StepFun Messages의 구조화 출력은 SDK가 거부한다. 미지원 항목을 테스트 코드에서 미리 차단하지 않으며, 대표 모델의 결과를 같은 공급자의 모든 모델로 일반화하지 않는다.

실패했다고 프로토콜이나 모델을 바꾸지 않는다. 명시한 대체 모델은 Orchestrator가 허용한 정책 및 기존 대체 조건을 모두 충족할 때만 사용한다.

## 검증 명령

- `pnpm -r test`: 합성 응답으로 어댑터 시나리오를 확인한다. 실제 키와 공급자 요청은 없다. 벤치 명령의 테스트도 이때 실행되며, 임시 루프백 서버만 사용한다.
- `pnpm adapters:live`: 환경에 전용 API 키가 있는 공급자에만 짧은 글 응답, 단일 툴 호출, 스트리밍을 한 번씩 요청한다. **실제 API 요청이며 비용이 발생할 수 있다.** 기본은 기존 종량제 공급자당 한 가지 프로토콜과 구독 플랜의 Chat·Messages 두 가지다. 구독 플랜은 `COW_PLAN_PRESETS_ENABLED`에 기본 ID가 없으면 키를 등록했어도 `비활성`으로 표시하고 요청하지 않는다. 활성화가 공급자 허가를 대신하지 않는다. 예를 들어 `pnpm adapters:live -- --adapter stepfun-anthropic`으로 특정 프리셋을 고를 수 있다. 활성화된 플랜이나 기존 공급자의 키가 없으면 `건너뜀(키 없음)`으로 표시하고, 하나라도 실패하면 종료 코드는 1이다. 키, 헤더, 응답 원문은 출력하지 않는다.
- `pnpm adapters:bench -- --base-url http://127.0.0.1:11434/v1 --model <id> --runs 5 --out bench.json`: 키 없이 지정한 OpenAI 호환 서버에 위 세 시나리오를 반복한다. 기본 3회이며, 첫 번째 비어 있지 않은 텍스트 조각까지의 시간, 완료까지 공급자가 보고한 출력 토큰 수/초, 툴 성공률을 표시한다. 시간과 토큰/초는 성공 표본의 중앙값이다. 사용량이 없으면 토큰/초를 추정하지 않는다. JSON에는 모델 이름·성공 여부·시간·속도만 남긴다. `--out`을 생략하면 새 `adapters-bench-<시각>.json`에 저장한다. 기존 파일은 덮어쓰지 않는다. 출력 디렉터리와 그 상위 디렉터리의 권한을 확인한다. 출력 디렉터리는 명령을 실행한 사용자만 쓸 수 있어야 하며, 실제 경로의 상위 디렉터리는 `/tmp`처럼 sticky 비트가 설정된 경우에만 그룹·기타 쓰기를 허용한다.

라이브 검증의 모델 ID는 선택적으로 `COW_ADAPTER_LIVE_ANTHROPIC_MODEL`, `COW_ADAPTER_LIVE_ZAI_MODEL`, `COW_ADAPTER_LIVE_MINIMAX_MODEL`, `COW_ADAPTER_LIVE_STEPFUN_MODEL`, `COW_ADAPTER_LIVE_QWENCLOUD_MODEL`로 지정한다. 일반 OpenAI 호환 공급자는 전용 `COW_ADAPTER_LIVE_OPENAI_API_KEY`, `COW_ADAPTER_LIVE_OPENAI_BASE_URL`, `COW_ADAPTER_LIVE_OPENAI_MODEL`이 필요하다. 일반 OpenAI 호환 진단 주소의 HTTPS origin은 `COW_PROVIDER_KEY_ORIGINS`의 `COW_ADAPTER_LIVE_OPENAI_API_KEY` 항목에도 등록해야 한다. 키 값은 명령행 인수로 넘기지 않는다.
