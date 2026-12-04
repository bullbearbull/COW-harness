# 이벤트 기록과 학습 데이터

COW-harness는 Coordinator를 로컬에서 돌릴 수 있는 크기의 모델로 바꿔 끼우는 것을 목표로 한다. 그 모델은 지난 Coordinator 대화로 학습한다. 이 문서는 대화를 어떤 형식으로 남기고, 학습 데이터로 어떻게 바꾸고, 민감 정보를 어디서 거르는지 정한다.

## 1. 이벤트 기록

엔진은 일어난 일을 모두 `event` 표에 순서대로 쌓는다. 고치거나 지우지 않는다. 게시판 화면, 감사 기록, 학습 데이터가 모두 여기서 나온다.

| `type` | 무엇 |
| --- | --- |
| `message.<kind>` | 03의 메시지 봉투 전체(`chat.message`, `thread.open` 등) |
| `tool.call`, `tool.result` | 에이전트의 도구 호출과 결과(`ToolResult`) |
| `model.turn` | 모델 호출 한 번의 메타데이터: 역할, 모델 이름, 토큰 수, 걸린 시간. 프롬프트 본문은 넣지 않는다 |
| `session.*`, `activity.created` | 에이전트 세션의 생성, 상태 변화, 활동 |
| `decision.*` | 결정 카드의 요청, 답, 거둠, 실행 결과 |
| `issue.*`, `comment.*`, `link.*` | 게시판의 변경 |
| `memory.updated` | 기억 문서의 변경(앞뒤 내용) |

내보내기 형식은 한 줄에 이벤트 하나인 JSONL이다.

```json
{"id":"evt_01JF3Q9A0B1C2D3E4F5G6H7J8K","ts":"2026-12-04T06:29:40Z","project":"prj_01JF3Q2A4B5C6D7E8F9G0H1J2K","thread":null,"type":"tool.call","actor":{"kind":"coordinator","id":"act_01JF3Q2C0RD1NAT0R00000000A"},"trust":"relay","payload":{"tool":"thread_open","callId":"call_1","input":{"title":"Fix the export button on Safari","goal":"Export works on Safari 18 and the fix has a test.","citeMessageIds":["evt_01JF3Q7Y6X5W4V3T2S1R0Q9P8N"]}}}
```

## 2. Coordinator 학습 샘플

Coordinator가 한 번 움직일 때마다 샘플 하나를 만든다.

- 입력: 역할 설명과 도구 정의, 그 시점의 기억 목록과 관련 기억, 프로젝트 채팅의 최근 대화, 열린 스레드의 요약, 그리고 이번 움직임을 부른 이벤트(사람 메시지나 스레드 보고).
- 출력: Coordinator의 답. 사람에게 하는 말, 도구 호출, 또는 둘 다.

형식은 OpenAI 호환 chat 형식(`messages`와 `tools`)이다. 학습 도구는 학습을 시작할 때 고르고, 필요하면 이 형식에서 바꾼다.

```json
{
  "tools": [{"type": "function", "function": {"name": "thread_open", "parameters": {"type": "object"}}}],
  "messages": [
    {"role": "system", "content": "You are the Coordinator of project <PROJECT_1>. …"},
    {"role": "user", "content": "<PERSON_1>: The export button does nothing on Safari. Can you look?"},
    {"role": "assistant", "content": null, "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "thread_open", "arguments": "{\"title\":\"Fix the export button on Safari\",\"goal\":\"Export works on Safari 18 and the fix has a test.\",\"citeMessageIds\":[\"m_1\"]}"}}]},
    {"role": "tool", "tool_call_id": "call_1", "content": "{\"ok\":true,\"data\":{\"threadId\":\"t_1\"}}"},
    {"role": "assistant", "content": "I started a thread for the Safari export bug."}
  ]
}
```

샘플을 만들 때 지키는 것:

- 도구 정의는 그 시점의 `packages/protocol` 스키마에서 만든다. 스키마가 바뀌면 이전 샘플은 버전을 표시하고 변환하거나 뺀다.
- 식별자는 샘플 안에서만 통하는 짧은 이름(`m_1`, `t_1`)으로 바꾼다.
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

이름처럼 패턴으로 찾기 어려운 항목은 프로젝트마다 목록 파일(git에서 뺀다)을 두고 거기서 찾는다. 개인정보 탐지 라이브러리를 더할지는 학습을 시작할 때 정한다.

## 5. 평가

로컬 Coordinator로 바꾸기 전에, 학습에 쓰지 않은 대화로 아래를 잰다.

- 다음 움직임 일치: 같은 상황에서 같은 도구를 골랐는지(답만 해야 할 때 답만 했는지 포함).
- 인자 유효성: 도구 인자가 스키마에 맞는지.
- 규칙 위반: 직접 작업하려 했는지, 사람 대신 결정했는지, 사람 원문 첨부를 빠뜨렸는지.

기준을 넘은 모델만 OpenAI 호환 공급자로 등록해 Coordinator에 붙인다.
