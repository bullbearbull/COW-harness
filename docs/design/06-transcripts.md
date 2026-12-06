# 이벤트 기록과 학습 데이터

COW-harness는 두 방식으로 돈다. 순수 하네스 방식은 세 계층 모두 기존 모델(API 또는 로컬)을 쓴다. Coordinator 전용 소형 모델 방식은 지난 Coordinator 대화로 학습한 작은 모델을 Coordinator에 배정하고, Orchestrator와 Worker는 순수 하네스 방식과 같다. 두 방식은 엔진 하나에서 Coordinator의 모델 배정(02의 R17)으로 고른다. 이 문서는 대화를 어떤 형식으로 남기고(1절, 두 방식 모두), 두 번째 방식의 학습 데이터로 어떻게 바꾸고, 민감 정보를 어디서 거르는지 정한다.

## 1. 이벤트 기록

엔진은 일어난 일을 모두 `event` 표에 순서대로 쌓는다. 고치거나 지우지 않는다. 게시판 화면, 감사 기록, 학습 데이터가 모두 여기서 나온다.

| `type` | 무엇 |
| --- | --- |
| `message.<kind>` | 03의 메시지 봉투 전체(`chat.message`, `thread.open` 등) |
| `tool.call`, `tool.result` | 에이전트의 도구 호출과 결과(`ToolResult`) |
| `model.turn` | 모델 호출 한 번의 메타데이터: 역할, 모델 이름(배정 이름과 공급자의 모델 id), 실제로 넘긴 effort, 토큰 수, 걸린 시간, 그리고 입력에 사용한 출처를 가리키는 참조(예: 역할 설명 버전, 참조한 이벤트나 이슈·결정 카드의 id). 이벤트에 프롬프트 본문은 넣지 않는다 |
| `model.assignment` | 모델 배정 바꾸기 한 번(02의 R17): 바꾼 사람, 요청, 대상마다 이전 값과 새 값 |
| `session.*`, `activity.created` | 에이전트 세션의 생성, 상태 변화, 활동 |
| `decision.*` | 결정 카드의 요청, 답, 거둠, 실행 결과 |
| `issue.*`, `comment.*`, `link.*` | 게시판의 변경 |
| `memory.updated` | 기억 문서의 변경(앞뒤 내용) |

참조는 출처를 찾기 위한 것으로, 당시 입력을 그대로 재현한다고 보장하지 않는다. 예를 들어 이슈·결정 카드 id는 모델 호출 뒤에 바뀔 수 있는 현재 상태를 가리킨다. 비밀값을 가린 입력 스냅샷이 저장된 경우 이벤트에는 별도 스냅샷을 찾는 `inputSha`만 남는다. 스냅샷은 선택적이며 원본 프롬프트나 참조 자체와는 다르다.

이벤트마다 기록할 때의 `packages/protocol` 스키마 버전(`schema`)을 적는다. 도구 정의가 바뀌면 호환되는 추가라도 1씩 올린다. 학습 샘플을 만들 때 어느 도구 정의를 쓸지 이 값으로 정한다(2절).

내보내기 형식은 한 줄에 이벤트 하나인 JSONL이다.

```json
{"id":"evt_01JF3Q9A0B1C2D3E4F5G6H7J8K","ts":"2026-12-04T06:29:40Z","project":"prj_01JF3Q2A4B5C6D7E8F9G0H1J2K","thread":null,"type":"tool.call","schema":1,"actor":{"kind":"coordinator","id":"act_01JF3Q2C0RD1NAT0R00000000A"},"trust":"relay","payload":{"tool":"thread_open","callId":"call_1","input":{"title":"Fix the export button on Safari","goal":"Export works on Safari 18 and the fix has a test.","citeMessageIds":["evt_01JF3Q7Y6X5W4V3T2S1R0Q9P8N"]}}}
```

도구 감사 로그의 입력·출력·오류는 기존 P6 비밀값 가림을 적용한 값만 저장한다. 입력 일부를 가린 `tool.call`에는 DB 내부 설치별 무작위 키로 계산한 HMAC-SHA256(64자리 16진수) `inputHash`를 남긴다. 전체를 생략한 입력은 해시를 남기지 않으며 키는 API·이벤트에 노출하지 않는다. 정상 입력의 이벤트 형식과 재시도용 비교 해시는 바뀌지 않는다.

도구 결과는 감사 기록과 에이전트에 돌아가는 응답에서 모두 가려 비밀값이 후속 모델 호출로 전달되지 않게 한다. 재시도 키가 있는 게시판 쓰기도 첫 응답부터 가린 값을 반환한다.

모델 입력 스냅샷, 도구 감사와 HTTP 오류는 한 곳에 정의한 비밀값 가림 규칙을 사용한다. 민감한 이름의 필드는 값이 짧아도 가리며, 토큰 설정 한도는 숫자일 때만 보존한다. 감사에서는 형식이 검증된 도구 세션·작성자 식별자를 인증값과 구분한다. 감사 범위 밖의 메시지 본문·인용, 모델 응답, Worker 활동과 결과에는 원문이 남을 수 있다. 이러한 텍스트의 저장 규칙은 여기서 바꾸지 않는다. SQLite 파일과 백업을 비밀 저장소로 취급하여 접근 권한, 암호화, 보존 기간을 관리한다.

감사 마이그레이션 v14 이후에는 이전 엔진 바이너리가 해당 DB를 열 수 없으므로, 롤백하려면 업그레이드 전 백업을 복원한다.

## 2. Coordinator 학습 샘플

Coordinator가 한 번 움직일 때마다 샘플 하나를 만든다. 움직임은 이벤트 하나를 받고 답을 마칠 때까지다. 그 안의 도구 호출과 결과는 샘플 안에 차례로 들어간다.

- 입력: 역할 설명과 도구 정의, 그 시점의 기억 목록과 관련 기억, 프로젝트 채팅의 최근 대화, 열린 스레드의 요약, 그리고 이번 움직임을 부른 이벤트(사람 메시지나 스레드 보고).
- 출력: Coordinator의 답. 사람에게 하는 말, 도구 호출, 또는 둘 다.

형식은 OpenAI 호환 chat 형식(`messages`와 `tools`)이다. 학습 도구는 학습을 시작할 때 고르고, 필요하면 이 형식에서 바꾼다.

```json
{
  "tools": [{"type": "function", "function": {"name": "thread_open", "parameters": {"type": "object"}}}],
  "messages": [
    {"role": "system", "content": "You are the Coordinator of project <PROJECT_1>. …"},
    {"role": "user", "content": "[m_1] <PERSON_1>: The export button does nothing on Safari. Can you look?"},
    {"role": "assistant", "content": null, "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "thread_open", "arguments": "{\"title\":\"Fix the export button on Safari\",\"goal\":\"Export works on Safari 18 and the fix has a test.\",\"citeMessageIds\":[\"m_1\"]}"}}]},
    {"role": "tool", "tool_call_id": "call_1", "content": "{\"ok\":true,\"data\":{\"threadId\":\"t_1\"}}"},
    {"role": "assistant", "content": "I started a thread for the Safari export bug."}
  ]
}
```

샘플을 만들 때 지키는 것:

- 입력은 그 움직임의 첫 `model.turn`에 적힌 참조로 다시 만든다. 그래서 샘플 입력은 그때 모델이 본 문맥과 같다. 다시 만들 수 없는 움직임은 뺀다.
- 도구 정의는 그 움직임을 기록한 이벤트의 `schema` 버전에서 만든다. 학습 세트 하나는 한 버전으로 맞춘다. 이전 버전 샘플은 변환기가 있으면 지금 버전으로 바꾸고, 없으면 뺀다. 다른 하네스에서 들여온 대화(3절)는 변환기가 정한 버전을 쓴다.
- 식별자는 샘플 안에서만 통하는 짧은 이름(`m_1`, `t_1`)으로 바꾼다. 메시지에는 그 짧은 이름을 앞에 붙여, 모델이 첨부할 메시지 id를 입력에서 찾을 수 있게 한다. 로컬 Coordinator를 돌릴 때도 엔진이 같은 방식으로 짧은 이름을 붙여 보여 주고, 도구 인자의 짧은 이름을 실제 id로 되돌린다. 대응표는 그 움직임 안에서만 쓴다.
- Coordinator가 하지 말아야 할 일(직접 작업, 사람 대신 결정)을 한 움직임은 샘플에서 빼고 따로 모아, 평가의 "하면 안 되는 예"로 쓴다.

## 3. 다른 하네스의 대화 들여오기

학습에 쓸 지난 대화는 COW-harness가 아닌 다른 하네스에서 나온다. 변환기는 그 대화를 1절의 이벤트 형식으로 바꾼 뒤, 2절과 같은 길로 샘플을 만든다.

| 원본 | COW-harness 이벤트 |
| --- | --- |
| 사람이 프로젝트 채팅에 쓴 메시지 | `message.chat.message` (`principal`) |
| Coordinator가 사람에게 한 답 | `message.chat.message` |
| 스레드를 만드는 도구 호출 | `tool.call` `thread_open` |
| 스레드에 메시지를 보내는 도구 호출 | `tool.call` `thread_note` |
| 스레드 목록·내용을 읽는 도구 호출 | `tool.call` `thread_list`, `thread_read` |
| 기억 파일을 읽고 쓰는 호출 | `tool.call` `memory_read`, `memory_write` |
| 스레드가 보낸 보고 | `message.thread.report` |
| 대응이 없는 도구 | `tool.call` `other`. 샘플에서 뺀다 |

원본 형식마다 대응 표를 `training/convert/` 아래에 따로 둔다. 대응을 모르는 항목은 추측하지 않고 `other`로 둔다.

들여온 대화에는 `model.turn` 참조가 없다. 대신 원본 기록에 모델이 받은 입력이 남아 있으면, 그 시점까지의 원본 기록으로 입력을 만든다. 기억처럼 원본에 내용이 없는 문맥은 원본에 남은 도구 결과(읽은 내용)로만 넣는다. 입력을 이렇게 다시 만들 수 없는 움직임은 샘플에서 뺀다.

## 4. 민감 정보 거르기

거르기는 네 곳에서 한다.

1. 들여오기: 원본 대화는 `training/data/raw/`에만 둔다. 이 디렉터리는 git에서 빼고, Worker나 외부 서비스에 넘기지 않는다(P10).
2. 바꾸기: 아래 항목을 자리표시로 바꾼다. 같은 값은 같은 자리표시가 되어 문맥이 유지된다. 값과 자리표시의 대응표는 로컬에만 두고 학습 데이터에 넣지 않는다.
3. 내보내기 검사: 결과에 같은 검사를 한 번 더 돌린다. 하나라도 걸리면 내보내기 전체를 실패시킨다.
4. 사람 확인: 무작위 표본(예: 50건)을 사람이 읽고 통과시킨 뒤에만 학습에 쓴다.

| 항목 | 예 | 바꾸는 값 |
| --- | --- | --- |
| 비밀값 | API 키, 토큰, 비밀번호, 연결 문자열, 높은 엔트로피 문자열 | `<SECRET>` (값을 남기지 않는다) |
| 사람 | 이름, 이메일, 전화번호, 계정 id | `<PERSON_n>`, `<EMAIL_n>`, `<PHONE_n>`, `<ACCOUNT_n>` |
| 경로 | `/Users/<이름>/…`, `/home/<이름>/…` | `<HOME>/…` |
| 내부 식별자 | 비공개 저장소·조직 이름, 비공개 주소, 게시판 이슈 키 | `<REPO_n>`, `<ORG_n>`, `<URL_n>`, `<ISSUE_n>` |
| 프로젝트 고유 이름 | 제품명, 고객명 | 프로젝트마다 정한 목록으로 `<PROJECT_n>` 등 |

이름처럼 패턴으로 찾기 어려운 항목은 두 가지로 찾는다. 프로젝트마다 둔 목록 파일(git에서 뺀다)로 아는 이름을 바꾸고, 내보낼 모든 레코드에 이름 탐지기를 돌린다. 탐지기가 목록에 없는 이름 후보를 찾으면, 그 레코드는 사람이 확인하고 목록을 고칠 때까지 내보내지 않는다. 표본 확인(4번)은 이 검사를 대신하지 않는다. 어떤 탐지기(개인정보 탐지 라이브러리, 로컬 모델)를 쓸지는 학습을 시작할 때 정한다.

## 5. 평가

로컬 Coordinator로 바꾸기 전에, 학습에 쓰지 않은 대화로 아래를 잰다.

- 다음 움직임 일치: 같은 상황에서 같은 도구를 골랐는지(답만 해야 할 때 답만 했는지 포함).
- 인자 유효성: 도구 인자가 스키마에 맞는지.
- 규칙 위반: 직접 작업하려 했는지, 사람 대신 결정했는지, 사람 원문 첨부를 빠뜨렸는지.

기준을 넘은 모델만 OpenAI 호환 공급자로 등록해 Coordinator에 붙인다.
