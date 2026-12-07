# 재시작 후 세션 재개와 자동 문맥 압축

이 문서는 제안이다. 현재 배포된 기능이나 공급자 계정에서 실제 검증한 기능이 아니다. 조사 범위는 08절 어댑터의 공개 공식 문서이며, 실제 키와 API 호출은 사용하지 않았다.

## 1. 현재 동작과 변경 목표

- Coordinator·Orchestrator의 깨우기는 DB에 남는다. `apps/server/src/agents/wakes.ts`는 같은 트리거·에이전트·시도의 영속 완료 이벤트를 우선 반영한다. 완료 없이 실제 도구/모델 실행 흔적이 남은 실행은 운영자 확인으로 넘기고, 알려진 트리거로 실행 흔적이 없는 첫 시도에만 한 번 재실행을 허용한다. 전 단계의 메시지·도구 진행 위치를 복원하는 것은 아니다.
- Worker는 `apps/server/src/workers/loop.ts`의 실행 중 문맥을 프로세스 메모리에 둔다. `apps/server/src/engine.ts`의 시작 복구는 예약·전달·읽기 실행·쓰기 작업공간 종료/마무리를 조정한다. 이전에 실행됐던 Worker의 모델 루프를 자동으로 이어서 돌리지는 않는다. 시작 전 예약을 처리하는 경로는 실제 실행 중인 세션의 재개와 구분한다.
- 목표는 세 역할이 원래 논리 세션 ID와 작업 흐름을 유지해 마지막으로 확인된 모델/도구 경계에서 재개하는 것이다. 모델 호출 결과의 미확정 구간을 줄이되, 외부 작업이 두 번 일어나는 것보다 보류를 우선한다.

## 2. 공급자별 결과 재조회와 압축

재조회는 이미 시작한 **동일 요청의 결과**를 얻는 기능이다. 대화 연결 ID, 공급자 로그용 요청 ID, 프롬프트/KV 캐시, 배치의 상관관계 키는 각각 다르며 그 자체로 재조회나 멱등을 보장하지 않는다. 호환 API의 범용 형식만으로 원본 공급자의 추가 기능을 받는다고 가정하지 않는다.

| 현재 어댑터 | 같은 요청의 결과 재조회 | 서버 압축·관련 기능 |
| --- | --- | --- |
| 일반 OpenAI 호환 Chat | 공식 OpenAI 서버의 [저장된 Chat Completion 조회](https://developers.openai.com/api/reference/cli/resources/chat/subresources/completions/methods/retrieve)는 저장된 응답 ID를 알아야 한다. 응답 ID를 놓친 요청과 호환 서버에는 보장하지 않는다. 별도 [Responses background](https://developers.openai.com/api/docs/guides/background)는 먼저 응답 ID를 받아 상태·결과를 조회할 수 있지만 현재 COW Chat 경로가 아니다. 클라이언트가 ID를 받기 전에 끊긴 구간은 여전히 남으며, 보존 기간과 데이터 정책을 별도 확인한다. | [Responses 압축](https://developers.openai.com/api/docs/guides/compaction)은 `compact_threshold`를 지정한 서버 압축과 별도의 `/responses/compact`를 문서화한다. 일반 Chat 기본값으로 적용되지 않는다. |
| Anthropic 직접 Messages | [일반 Messages](https://platform.claude.com/docs/en/api/messages/create)는 보낸 단건을 나중에 가져오는 계약으로 보지 않는다. [Message threads 베타](https://platform.claude.com/docs/en/build-with-claude/message-threads)는 저장된 문맥에서 이어서 생성하는 기능이다. 스트림이 일찍 끊기면 같은 continue를 재시도하거나 저장한 대화에서 새 요청을 해야 할 수 있으며 결과 조회는 아니다. [Message Batches](https://platform.claude.com/docs/en/api/messages/batches/retrieve)는 배치 ID와 결과 URL을 지원하는 별도 비동기 경로다. | [Messages 임계치 압축](https://platform.claude.com/docs/en/build-with-claude/compaction-threshold)은 지원 모델에서 베타 편집 전략을 명시적으로 켜야 하며 기본 150,000 입력 토큰이다. [온디맨드](https://platform.claude.com/docs/en/build-with-claude/compaction)는 별개다. |
| Z.AI PAYGO·Coding Plan | [Chat](https://docs.z.ai/api-reference/llm/chat-completion)·[Messages 연결](https://docs.z.ai/devpack/tool/claude)에서 단건 결과 GET이나 청구 멱등 계약은 확인하지 못했다. Chat의 `request_id`는 추적용으로만 본다. 공식 색인의 비동기 이미지·영상 결과 경로는 텍스트가 아니다. | [캐시](https://docs.z.ai/guides/capabilities/cache)는 압축이 아니다. 현재 두 경로에서 공급자 자동 압축 계약은 확인하지 못했다. |
| MiniMax PAYGO·M Plan | [Chat](https://platform.minimax.io/docs/api-reference/text-chat-openai)·[Messages](https://platform.minimax.io/docs/api-reference/text-chat-anthropic)는 동기/스트리밍 생성. 단건 결과 GET이나 청구 멱등 계약은 확인하지 못했다. | [프롬프트 캐시](https://platform.minimax.io/docs/api-reference/text-prompt-caching)는 압축이 아니다. 현재 경로에서 자동 압축 계약은 확인하지 못했다. |
| StepFun PAYGO·Step Plan | [Chat](https://platform.stepfun.ai/docs/en/api-reference/chat/chat-completion-create)·[Messages](https://platform.stepfun.ai/docs/en/api-reference/chat/messages-create)·[플랜 연결](https://platform.stepfun.ai/docs/en/step-plan/quick-start)에서 단건 결과 GET이나 청구 멱등 계약을 확인하지 못했다. | 현재 두 경로에서 공급자 자동 압축 계약은 확인하지 못했다. Step Code 제품의 동작은 API 계약으로 간주하지 않는다. |
| QwenCloud PAYGO·Token Plan | 현재 [Chat](https://docs.qwencloud.com/api-reference/chat/openai-chat)·[Messages](https://docs.qwencloud.com/api-reference/chat/anthropic)에는 문서화된 단건 재조회 보장이 없다. PAYGO의 별도 [Responses](https://docs.qwencloud.com/api-reference/chat/openai-responses)는 저장된 ID로 background 결과를 조회하며 보존·보관 한도가 있다. [Batch](https://docs.qwencloud.com/developer-guides/text-generation/batch)는 별도 작업 ID와 결과 파일을 쓰며 대화 호출을 대체하지 않는다. Token Plan에서 이를 가정하지 않는다. | 현재 Chat·Messages 경로에는 자동 압축 계약을 확인하지 못했다. Responses의 이전 ID 연결이나 캐시는 압축 보장이 아니다. |
| Ollama | 현재 Chat에서 확인되지 않는다. [Responses 호환](https://docs.ollama.com/api/openai-compatibility)도 문서상 무상태 경로다. | 적용하지 않는다. |
| llama.cpp | [서버 문서](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)의 Chat은 단건 내구 재조회 계약이 아니다. | KV/슬롯 기능은 압축이나 답 복구가 아니다. |
| vLLM | 현재 Chat에서는 확인되지 않는다. 별도 [Responses 저장](https://docs.vllm.ai/en/stable/api/vllm/entrypoints/openai/responses/serving/)은 옵션을 켜도 메모리 보관이어서 공급자 프로세스 재시작까지 견딘다고 보면 안 된다. | 현재 Chat에서는 확인되지 않는다. |
| LM Studio | 현재 [Chat](https://lmstudio.ai/docs/developer/openai-compat/chat-completions)에 확인되지 않는다. 별도 [Responses](https://lmstudio.ai/docs/developer/openai-compat/responses)의 이전 응답 ID는 문맥 연결이며 결과 GET·내구성 보장이 아니다. | 현재 Chat에서는 확인되지 않는다. |
| MLX LM | 공식 [서버 문서](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/SERVER.md)의 Chat에 확인되지 않는다. | 현재 Chat에서는 확인되지 않는다. |
| SGLang | 공식 [Chat](https://docs.sglang.io/docs/basic_usage/openai_api_completions)에서 단건 내구 재조회는 확인되지 않는다. | 현재 Chat에서는 확인되지 않는다. |

첫 구현은 COW DB를 기준으로 복원한다. 공급자 조회는 모델·프로토콜·리전·계정의 명시적 기능, 저장 동의, 보존 기한을 아는 새 어댑터에서만 켠다. OpenAI/QwenCloud Responses와 Anthropic의 별도 경로는 기존 SDK 호환 프리셋을 바꾸지 않고 우선 후속 검토한다. 조회 결과의 404·만료·권한 오류는 원 호출이 없었다는 증거가 아니다.

## 3. 내구 기록과 복원

세션은 같은 ID 아래 실행 세대를 가진다. 시작과 재개에서 프로젝트, 스레드/이슈, 역할/에이전트, 모델 이름과 정확한 공급자 모델·설정 버전, 상태, 시간, 단계 번호 및 한도, 원인 이벤트와 마지막 확인 지점을 저장한다. 체크포인트에는 마지막 확정 모델 답·도구 결과의 가림 처리된 참조, 압축 요약 버전과 포함 범위, 이후의 정확한 메시지 순서, 열린 결정/요청 ID, 작업공간 소유권 세대와 기준 브랜치·HEAD 참조를 둔다. 실행 중 단계의 요청 스냅샷 해시, 논리 호출 ID, 시도 번호, 전송/수락/완료 시점, 받은 공급자 ID 및 조회 기한, 사용량과 비용을 별도 기록한다.

실행 재구성 데이터는 프로젝트에 종속된 최소 범위의 저장소에 보관하고, 자격 증명·원본 비밀·인증 헤더를 기록에 남기지 않는다. 재구성 필드가 가림 처리 때문에 안전하게 재생 불가능하면 그 단계를 보류한다. 원래 사용자/도구 메시지의 신뢰 수준은 보존되며, 요약으로 이미 승인된 내용이나 새 권한을 만들지 않는다. 학습·공개용 이벤트와 복원 전용 데이터를 구분한다. 보관 및 삭제 정책을 프로젝트 단위로 적용한다.

1. 단독 엔진 lease를 잡고 세션의 실행 세대를 갱신한다. 구 세대의 늦은 응답과 프로세스 실행을 차단한다. Runner 권한·소유권·프로세스 종료 및 작업공간 증거를 확인하기 전에는 같은 영역에서 새 도구를 실행하지 않는다.
2. 가장 최근의 일관된 체크포인트를 읽고 그 뒤의 확정 모델·도구 이벤트를 순서대로 붙인다. 완료·취소와 운영자 보류, 사람 답변 대기, 예산 중단을 우선 적용하고, 같은 트리거에 완료 기록이 있으면 재발행하지 않는다. 재개할 때 모델·스키마·권한이 달라 원 기록으로 이어갈 수 없으면 운영자 확인을 받는다.
3. 모델 단계마다 보내기 전에 요청 의도를 기록하고, 식별자가 오면 즉시 적는다. 완료된 응답·도구 호출 목록·사용량을 같은 트랜잭션에서 확정한 뒤에만 작업을 넘긴다. 부분 스트림은 답 완료나 도구 실행 권한이 아니다.
4. 중단된 모델 요청은 지원되는 경우 같은 ID의 상태와 결과부터 기한 안에서 조회한다. 처리 중이면 다시 보내지 않는다. 결과가 복구 불가능하고 진행되지 않은 도구 효과와 예산·권한 상태를 확인했으면, 저장된 **그 모델 요청 하나만** 같은 모델·입력으로 새 시도로 한 번 보낸다. 같은 호스트가 명시적으로 지원할 때만 해당 호출의 멱등 키를 재사용한다. 다시 미확정이거나 정책에서 막으면 사람에게 알리고 보류한다. 과금이 확인되지 않은 원 시도는 0원으로 가정하지 않고 원장에 미상으로 따로 남긴다. 재전송 비용도 별도의 실제 시도로 센다.

### 도구는 완료 경계에서 한 번만 연결

확정 모델 응답에서 각 도구 호출의 논리 ID(세션·단계·호출 슬롯, 스키마/인자 해시)와 공급자 호출 ID를 같이 저장한다. 재시작 후 전달은 논리 ID로 기존 결과를 먼저 연결하고, 공급자가 새 ID를 냈다고 이미 실행한 도구를 반복하지 않는다. 결과에 맞춰 새 호출을 임의로 같은 작업으로 합치지도 않는다.

- DB 쓰기는 작업과 결과를 같은 트랜잭션에서 확정하거나 유일 키가 있는 outbox를 쓴다. 두 번 전달돼도 기존 결과만 반환한다.
- Runner·호스트 등 외부 효과는 호출 전에 대상의 사전 조건과 작업 식별자를 저장한다. 작업이 완료됐는지 읽기 전용 증거로 확인하고, 미실행이 확실하거나 외부 서비스가 동일 범위의 멱등을 보장할 때만 다시 요청한다. 변경 효과가 불확실하고 증명할 수 없으면 자동 재시도하지 않는다.
- 안전한 읽기도 결과가 이미 확정됐으면 그 값을 우선 재사용한다. 미확정 읽기의 제한적 재시도는 새 시도로 기록한다. 일반 셸, 게시, 병합, 파일 변경의 정확히 한 번 실행을 일반적으로 보장한다고 표현하지 않는다.

## 4. 자동 문맥 압축

[OpenAI Codex 설정](https://learn.chatgpt.com/docs/config-file/config-reference)은 모델별 기본 임계치를 사용하며 토큰 한도를 지정할 수 있다. [Claude Code](https://code.claude.com/docs/en/how-claude-code-works)는 모델의 압축 한도에 접근하면 자동으로 맥락을 정리하고, 저장소 지침과 압축 지시를 활용한다. [OpenCode](https://opencode.ai/docs/compaction/)는 기본 자동 압축, 15% 여유(최소 16k), 최근 약 15k 토큰 보존을 문서화한다. 이 값들을 해당 COW 모델에 그대로 이식하지 않는다.

COW 기본은 공급자에 독립적인 구조화 요약이다. 호출 직전 시스템·도구 스키마·최근 문맥을 모두 포함한 입력을 모델 토크나이저로 세고, 없으면 보수적으로 추정한다. 최대 문맥에서 출력·안전 여유를 확보한 입력 한도와 모델 입력 한도 중 작은 값을 사용한다. 그 값의 80%에 이르면 압축(설정 가능한 첫 제안)하고, 단계 수·시간 한도는 초기화하지 않는다. 모델 한도를 모르면 확인 가능한 설정을 먼저 요구하고, 길이 오류는 유효한 압축 후 모델 단계 하나만 한 번 재시도한다. 축소 실패·반복 한도 오류는 무한 재시도하지 않는다.

압축은 확인된 도구 완료 경계에서 진행한다. 미승인 결정과 진행 중 단계, 최신 사용자 지시 및 결정 원본 참조, 최근의 완결된 도구 호출/결과 쌍을 보존한다. 오래된 대화는 목표·제약, 결정 및 근거, 바뀐 파일과 HEAD/검증 결과, 남은 일과 다음 단계, 알려진 실패·미확정 상태로 요약한다. 요약은 도구 권한 없는 호출로 만들고 스키마·가림·크기 검증 후 새 체크포인트와 원본 범위를 원자적으로 교체한다. 실패하면 이전 원본을 유지한다. 명령 실행이나 권한 부여의 근거로 요약 자체를 사용하지 않으며 원래 감사 로그와 파일은 자르지 않는다. 공급자 전용 opaque 압축을 켜더라도 이동 가능한 COW 요약과 원본 참조는 유지한다.

## 5. 예산 중단과 운영

복원, 제한적 재전송, 압축은 COW-233의 프로젝트/역할 예산과 별개 한도로 우회하지 않는다. 모델 요청을 새로 보내기 전에 현재 예산을 검사하며 요약 호출과 재시도도 같은 원장에 실제 사용량을 남긴다. 이미 낸 비용은 기록된 모델 턴 식별자로 한 번만 반영한다. 읽기 전용 상태 조회는 새 모델 생성과 구분하며, 별도 과금이 있으면 그 금액도 기록한다. 집계가 불완전하면 COW-233의 부분 집계와 미상 비용 규칙을 적용한다. Soft-Stop·Hard-Stop 상태, 대기 중 제안과 중단 시점 체크포인트는 재시작 후에도 유지한다. 사람이 명시적으로 재개하기 전에는 새 모델 요청이나 압축을 시작하지 않는다.

**소유자 확인 필요:** 미확정 공급자 호출의 중복 과금 위험을 감수한 자동 1회 재전송을 어떤 계정에서 허용할지, 공급자 외부 저장/보관을 어떤 프로젝트·데이터 등급까지 허용할지, 복원 기록의 보존 기간과 접근권, 입력 80%와 출력 여유 기본값, 모델이 바뀌었을 때 수동 재개 범위. 초기값으로 외부 저장은 비활성화하고, 외부 효과가 미확정인 세션은 자동 재전송하지 않는 것을 제안한다.

## 6. 구현 분리 제안

1. DB 마이그레이션과 프로토콜: 세션 실행 세대, 체크포인트, 모델/도구 요청 저널 및 영속 유일성 제약, 가림·복원 권한, 재개·보류·압축 이벤트를 설계한다. 이전 DB는 현재의 보수적 복구 규칙으로 처리한다.
2. 엔진과 Worker 루프: 단독 lease, 읽기/쓰기 실행 증거, 도구 결과 연결, 예산/사람 대기를 포함해 세 역할을 복원한다. 호출 직전·시작 직후·외부 효과 후·결과 영속화 후 중단하는 합성 시험을 넣는다.
3. 모델 커넥터: 요청 영속 훅과 모델별 조회 기능, 시도별 사용량·미상 표시를 추가한다. 저장 동의와 기한은 기능 확인과 분리하고, 테스트는 가짜 응답으로만 한다.
4. 압축과 UI: 역할 공통 로컬 압축, 체크포인트 원자 교체와 오류 보류, 보존/재개 상태를 화면에 연결한다. 구현 때 02(세션 책임과 신뢰), 03(이벤트), 04(Worker 루프), 05(복원 상태/화면), 06(저장 정책), 08(공급자별 기능)을 갱신한다. 이번 작업에서는 그 파일을 바꾸지 않는다.
