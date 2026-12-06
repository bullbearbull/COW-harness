# 메시지와 도구

이 문서의 타입은 TypeScript로 적는다. 구현에서는 `packages/protocol`의 zod 스키마가 원본이 되고, 이 문서의 타입과 JSON Schema가 거기서 나온다.

## 1. 식별자와 공통 타입

식별자는 종류 접두어와 ULID를 붙인 문자열이다. ULID라서 만든 순서대로 정렬된다.

| 접두어 | 대상 |
| --- | --- |
| `prj_` | 프로젝트 |
| `act_` | 행위자(사람, Coordinator, Orchestrator, Worker) |
| `thr_` | 스레드 |
| `iss_` | 이슈. 화면에는 `<프로젝트 키>-<번호>`로 보인다 |
| `cmt_` | 댓글 |
| `ses_` | 에이전트 세션 |
| `acv_` | 활동 |
| `dec_` | 결정 카드 |
| `evt_` | 이벤트(메시지 포함) |

```ts
type Id = string;

type ActorKind = "human" | "coordinator" | "orchestrator" | "worker" | "system";
interface ActorRef { kind: ActorKind; id: Id }

// 02-architecture.md 4절. 엔진이 붙이고, 보낸 쪽이 적은 값은 무시한다.
type Trust = "principal" | "cited" | "relay" | "external";

interface OutputRef {
  kind: "pr" | "issue" | "file" | "doc" | "link";
  ref: string;   // URL, 이슈 id, 파일 경로
  title?: string;
}
```

## 2. 메시지 봉투

계층 사이의 모든 메시지는 같은 봉투에 담겨 이벤트 기록에 들어간다.

```ts
interface Envelope<K extends MessageKind = MessageKind> {
  id: Id;               // evt_…
  ts: string;           // ISO-8601, UTC
  projectId: Id;
  threadId?: Id;
  from: ActorRef;
  to: ActorRef;
  kind: K;
  body: BodyOf<K>;
  trust: Trust;         // 엔진이 붙인다
  cites?: Cite[];       // 첨부한 사람 원문
  replyTo?: Id;
  causedBy?: Id;        // 이 메시지를 낳은 이벤트
}

// 에이전트는 메시지 id만 넘기고, 엔진이 원문을 복사해 넣는다.
// 사람이 쓴 메시지가 아니면 첨부가 거부된다.
interface Cite { messageId: Id; author: ActorRef; ts: string; text: string }
```

## 3. 메시지 종류

| `kind` | 방향 | 본문 |
| --- | --- | --- |
| `chat.message` | 사람 ↔ Coordinator | `{ text, outputs? }` |
| `thread.open` | Coordinator → 엔진 (새 스레드와 Orchestrator를 만든다) | `{ title, goal, constraints? }` + `cites` |
| `thread.note` | Coordinator → Orchestrator, Orchestrator ↔ Orchestrator | `{ text }` + `cites?` |
| `thread.report` | Orchestrator → Coordinator | `{ outcome, summary, outputs }` |
| `thread.request` | Orchestrator → Coordinator | `{ text }` + `cites?` (새 스레드 요청 등) |
| `thread.message` | Orchestrator ↔ 사람 (스레드 안) | `{ text, outputs? }` |
| `checklist.update` | Orchestrator → 사람 | `{ title, steps }` |
| `decision.request` | Orchestrator → 사람 | `DecisionRequest` |
| `decision.answer` | 사람 → Orchestrator | `{ decisionId, chosen }` |
| `decision.close` | Orchestrator → 사람 | `{ decisionId, reason }` (질문이 필요 없어져 거둠) |
| `session.event` | 게시판 → Orchestrator | `{ sessionId, issueId, activity }` |

Orchestrator와 Worker는 직접 메시지를 주고받지 않는다. 둘 사이는 게시판의 이슈, 댓글, 에이전트 세션을 거친다(05). 그래서 Worker와 오간 내용이 모두 게시판에 남고, 사람이 화면에서 볼 수 있다.

```ts
interface ThreadOpen { title: string; goal: string; constraints?: string[] }

interface ThreadReport {
  outcome: "result" | "blocked" | "question";
  summary: string;        // Coordinator가 그대로 전할 수 있는 짧은 글
  outputs: OutputRef[];
}

interface ChecklistUpdate {
  title: string;
  steps: { text: string; state: "done" | "doing" | "todo" }[];
}

interface DecisionRequest {
  question: string;                 // 동사로 시작하는 짧은 질문
  options: DecisionOption[];        // 2~4개
  recommended: number;              // options의 번호, 0부터
  reason?: string;                  // 추천 이유
  action?: GuardedAction;           // 있으면 executes가 true인 선택지를 골랐을 때만 엔진이 실행
}
interface DecisionOption { label: string; consequence: string; executes?: boolean }

interface DecisionAnswer { decisionId: Id; chosen: number }
```

## 4. 결정 카드와 되돌릴 수 없는 일

되돌릴 수 없는 일은 `GuardedAction`으로만 실행된다. Orchestrator가 병합 도구를 직접 부르는 대신, 카드에 실행할 일을 담아 올리고 사람의 선택을 기다린다.

```ts
type GuardedAction =
  | { type: "pr.merge"; repo: string; pr: number; headSha: string; method: MergeMethod }
  | { type: "branch.delete"; repo: string; branch: string; sha: string }
  | { type: "preserved_ref.discard"; repo: string; issueId: string; ref: string; sha: string }
  | { type: "message.external"; channel: string; to: string[]; body: string };

// 프로젝트 설정에서 허용한 방식만 쓴다. 기본은 squash 하나다(02의 R7).
type MergeMethod = "squash" | "merge" | "rebase";
```

- `recommended`는 실제 선택지를 가리키는 0부터 시작하는 정수다. 즉, `0 <= recommended < options.length`다. 선택지가 두 개면 `0`과 `1`만 가능하다.
- `action`이 있으면 선택지 중 적어도 하나에 `executes: true`가 있어야 한다. `action`이 없으면 어떤 선택지에도 `executes: true`를 둘 수 없다. 두 경우 모두 실행하지 않는 선택지는 `executes: false`로 표시하거나 필드를 생략할 수 있다.
- 예: `pr.merge` 작업을 담은 카드에서 첫 선택지인 ‘병합’은 `executes: true`, 두 번째인 ‘보류’는 `executes: false`로 두고 `recommended: 1`로 보류를 추천할 수 있다. 작업 없는 ‘A안’/‘B안’ 카드에서는 두 선택지 모두 `executes`를 생략하고 `recommended: 0`으로 A안을 추천할 수 있다.
- 카드 하나에 답은 한 번이다. `principal`만 답할 수 있다.
- `pr.merge`의 `method`는 프로젝트 설정이 허용한 방식이어야 한다. 엔진은 카드를 올릴 때 확인해 허용 밖이면 `decision_request`를 `invalid_input`으로 거부하고, 실행 직전에 다시 확인한다.
- `preserved_ref.discard`는 프로젝트 소유자만 요청하고 승인할 수 있는 로컬 보존 작업 폐기다. Orchestrator 도구로 요청하거나 실행하지 않으며, 원격 브랜치는 삭제하지 않는다. `sha`는 대상 커밋의 소문자 16진수 40자 또는 64자 문자열이다.
- 위 로컬 폐기처럼 소유자가 직접 관리하는 작업을 제외하고, 사람이 `executes: true`인 선택지를 고르면 Orchestrator가 `decision_execute`를 부른다. 엔진은 실행 직전에 상태를 다시 본다. `pr.merge`는 PR의 지금 head가 `headSha`와 다르면 실행하지 않고, 카드에 그 사실을 남긴다. 엔진은 이전 카드를 닫고 최신 head와 읽을 수 있는 diff·검사 요약을 기존 스레드 메시지로 Orchestrator에 보낸다. Orchestrator는 새 head를 검토해 새 카드를 올리며, 이전 승인은 승계하지 않는다.
- 사람이 카드 대신 말로 답해도 `GuardedAction`은 실행되지 않는다. 말이 허락인지는 엔진이 확인할 수 없으므로, 되돌릴 수 없는 일은 카드 선택으로만 한다. Orchestrator는 사람에게 열린 카드에서 고르도록 안내한다.
- Orchestrator는 답을 기다리는 동안 되돌릴 수 있는 일(브랜치, 초안 PR, 파일 수정)은 추천안대로 계속한다.

## 5. 계층별 도구

도구는 계층마다 정해져 있다. 표에 없는 도구는 그 계층에서 쓸 수 없다.

### Coordinator

| 도구 | 하는 일 |
| --- | --- |
| `thread_open(title, goal, citeMessageIds, constraints?)` | 새 스레드와 Orchestrator를 만든다 |
| `thread_note(threadId, text, citeMessageIds?)` | 스레드에 메모를 보낸다 |
| `thread_list(state?)`, `thread_read(threadId, cursor?)` | 스레드 목록과 내용을 읽는다. 기본 목록은 숨김 스레드를 제외한다 |
| `thread_status(threadId, action)` | 스레드를 완료(`complete`), 숨김(`hide`), 다시 열기(`reopen`)한다. 거절 시 남은 일의 종류와 ID를 돌려준다 |
| `chat_reply(text, outputs?)` | 사람에게 답한다 |
| `memory_read(subject?)`, `memory_write(subject, content)` | 기억을 읽고 쓴다 |
| `board_query(filter)` | 게시판을 읽는다(쓰기는 없다) |

### Orchestrator

| 도구 | 하는 일 | 되돌릴 수 있나 |
| --- | --- | --- |
| `thread_reply(text, outputs?)` | 스레드에서 사람에게 답한다 | 예 |
| `checklist_update(title, steps)` | 체크리스트를 통째로 바꾼다 | 예 |
| `decision_request(DecisionRequest)` | 결정 카드를 올린다 | 예 |
| `decision_close(decisionId, reason)` | 필요 없어진 카드를 거둔다 | 예 |
| `decision_diff_comments(decisionId, before?)` | 내 스레드의 커밋 고정 줄 댓글을 읽는다. 댓글은 병합 승인으로 취급하지 않는다 | 예 |
| `report(outcome, summary, outputs)` | Coordinator에 보고한다 | 예 |
| `request_thread(text, citeMessageIds?, idempotencyKey?)` | Coordinator에 새 스레드를 부탁한다 | 예 |
| `issue_save(issue)`, `comment_save(issueId, body, parentId?)` | 이슈와 댓글을 쓴다 | 예 |
| `board_query(filter)` | 게시판을 읽는다 | 예 |
| `role_list()` | 역할 목록. 역할마다 배정된 모델과 effort, 이번 호출에 고를 수 있는 모델과 effort, 한도, 지금 쓸 수 있는지 | 예 |
| `worker_call(issueId, role, model?, effort?, directive, branchSlug?, reason)` | Worker를 부른다. 지시 댓글이 달리고 세션이 열린다. `model`과 `effort`를 비우면 새 세션은 역할의 배정값을 쓰고, 열린 세션에 들어갈 때는 그 세션의 값을 그대로 쓴다. 넘기면 사람이 그 역할에 허용한 범위(04의 1절) 안이어야 하고, 밖이면 `forbidden`이다. 같은 역할의 열린 세션이 있으면 그 세션에 `prompt`로 들어가고, 그 세션과 다른 모델이나 effort를 넘기면 `conflict`다. 브랜치에 쓰지 않는 역할은 `branchSlug`를 받지 않고(넘기면 `invalid_input`), 다른 세션과 함께 열린다. `branchSlug`는 이슈의 첫 worker 호출에서만 쓴다. 이슈에 묶기 전에 경계 검사를 거치고, 걸리면 `invalid_input`이다. 이슈에 이미 브랜치가 있으면 그 브랜치를 쓰고, 다른 `branchSlug`를 넘기면 `conflict`다. 넘기기는 같은 브랜치에서 이어 간다(P2) | 예 |
| `worker_prompt(sessionId, text)`, `worker_cancel(sessionId, reason)` | 세션에 말을 더하거나 멈춘다 | 예 |
| `repo_branch_verify(repo, branch, base, allowedPaths)` | 원격 head, 커밋, 바뀐 파일, 범위 밖 파일, 경계 검사 결과 | 예 |
| `checks_run(repo, ref, profile)` | 확인 명령을 돌린다. 명령마다 종료 코드와 출력 끝부분 | 예 |
| `pr_open(repo, head, base, title, body)` | PR을 연다. 제목과 본문은 경계 검사를 거친다 | 예(닫을 수 있다) |
| `pr_link_issue(repo, pr, issueId, relation)` | 게시판 쪽에서 PR과 이슈를 잇는다(`closes`, `contributes`) | 예 |
| `pr_status(repo, pr)` | head, 병합 가능 여부, 검사, 리뷰, 봇 지적 | 예 |
| `decision_execute(decisionId)` | 사람이 고른 카드의 `GuardedAction`을 실행한다 | 아니오, P1 |
| `memory_read(subject?)`, `memory_write(subject, content)` | 기억을 읽고 쓴다 | 예 |

`worker_call`의 `reason`에는 일의 난이도 판단과, 그 역할·모델·effort를 고른 이유를 적는다(02의 R16). 이벤트 기록에 남아서, 나중에 배분을 돌아볼 때 쓴다.

### 게시판 조회, 프로젝트 기억과 스레드 부탁

`board_query({ filter })`의 조회 범위는 호출한 쪽의 프로젝트다. 프로젝트를
입력으로 지정하거나 다른 프로젝트의 이슈·팀·태그를 조회할 수 없다.
다른 프로젝트의 식별자나 없는 식별자는 `not_found`, 잘못된 입력은
`invalid_input`으로 응답한다.

| 필터 | 응답 |
| --- | --- |
| `{ kind: "issues", team?, statusTypes?, labels?, assignee?, delegate?, text?, limit?, cursor? }` | `{ issues, nextCursor }`. 이슈마다 키·제목·상태·팀·태그·담당자·위임받은 Worker·갱신 시각만 주고 본문은 주지 않는다. |
| `{ kind: "issue", issue }` | `{ issue }`. 이슈 id 또는 키로 찾는다. 목록 항목에 이슈 id, 본문, 최근 댓글 최대 20개(오래된 순), 링크, 관계 및 열린 세션 요약을 더한다. |
| `{ kind: "teams" }` | `{ teams }`. 프로젝트의 팀 id·키·이름을 준다. |
| `{ kind: "labels", team }` | `{ labels }`. 지정한 팀의 태그 id·이름·색을 준다. |

`team`은 팀 id 또는 팀 키, `labels`는 태그 id 배열, `assignee`와
`delegate`는 행위자 id다. 상태 유형은 `backlog`, `unstarted`,
`started`, `review`, `completed`, `canceled`다. 상태 유형과 태그는
각 배열 안에서 하나라도 일치하면 되고, 다른 필터끼리는 모두 일치해야 한다.
`text`는 제목과 본문에서 문자를 그대로 찾는다. 이슈 번호 내림차순으로
보여 주고, 페이지 크기는 기본 20개, 최대 50개다. 다음 페이지에는
응답의 숫자형 `nextCursor`를 `cursor`로 넘긴다. 계속 읽을 항목이 없으면
`nextCursor`는 `null`이다.

`memory_read()`는 `{ subjects }`, `memory_read(subject)`는
`{ subject, content }`를 준다. 결정 기억을 읽을 때 저장된 내용의 일부가
자동 기록으로 확인되지 않으면 선택적 `decisionMemoryProvenance` 필드로 그
출처를 구분한다. 같은 프로젝트에 해당 주제가 없으면
`not_found`다. `memory_write(subject, content)`는 `{ subject }`를
반환한다. 주제는 영문 소문자와 숫자를 하이픈으로 이은 최대 64자이며,
본문은 UTF-8 기준 최대 16 KiB다. 같은 주제를 저장하면 덮어쓰고
`memory.updated`를 남긴다. 비밀값이 있으면 입력·오류에서 그 값을 드러내지
않고 `invalid_input`으로 거부한다. 시스템 전용 결정 기억 주제에 대한 쓰기는 `reserved_subject`로 거부하며 읽기는 허용한다.

`request_thread(text, citeMessageIds?, idempotencyKey?)`는 경계 검사를 통과한 글을
`thread.request`로 기록하고, Coordinator의 다음 움직임에 글과 인용을
전한다. 결과에는 `{ messageId }`가 들어가며, 이 도구가 스레드를 직접
열지는 않는다. 답을 잃어 같은 요청을 재시도할 때는 같은 멱등 키를 사용한다.
인용은 같은 프로젝트에서 사람이 직접 쓴 메시지만 가능하며,
그 외에는 `invalid_input`이다.

### Worker

Worker는 위의 하네스 도구를 부르지 않는다. 역할별 도구 묶음(04의 1절)만 쓰고, 도구 호출마다 엔진 정책을 거친 뒤 러너에서 실행된다(search의 웹 검색은 엔진이 부른다). 활동과 결과는 엔진이 게시판에 남긴다. 자세한 내용은 04의 4절에 있고, 다음 버전의 바깥 에이전트는 04의 8절을 따른다.

## 6. 도구 결과와 오류

```ts
type ToolResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string; retryable: boolean } };

type ErrorCode =
  | "invalid_input"   // 스키마에 맞지 않음
  | "reserved_subject" // 시스템 전용 기억 주제에 쓰기 요청
  | "not_found"
  | "forbidden"       // 정책이 막음(P1~P10). message에 규칙 번호를 적는다
  | "conflict"        // head가 바뀜, 세션이 잠김 등
  | "limit"           // 한도, 요청 수 제한
  | "upstream"        // 저장소 호스트나 Worker 쪽 오류
  | "timeout";
```

무언가를 만드는 도구(`thread_open`, 새 `issue_save`, `worker_call`, `pr_open`, `decision_request`)는 `idempotencyKey`를 받는다. 같은 키로 다시 부르면 처음 결과를 돌려준다. 네트워크가 끊겨 다시 시도할 때 같은 PR이나 세션이 두 번 생기지 않게 하려는 것이다.

## 7. 예: 스레드를 여는 메시지

```json
{
  "id": "evt_01JF3Q8Z7K2W9M4N5P6R7S8T9V",
  "ts": "2026-12-04T06:29:33Z",
  "projectId": "prj_01JF3Q2A4B5C6D7E8F9G0H1J2K",
  "from": { "kind": "coordinator", "id": "act_01JF3Q2C0RD1NAT0R00000000A" },
  "to": { "kind": "system", "id": "act_01JF3Q2ENG1NE0000000000000" },
  "kind": "thread.open",
  "body": {
    "title": "Fix the export button on Safari",
    "goal": "Export works on Safari 18 and the fix has a test."
  },
  "trust": "relay",
  "cites": [
    {
      "messageId": "evt_01JF3Q7Y6X5W4V3T2S1R0Q9P8N",
      "author": { "kind": "human", "id": "act_01JF3Q2PERS0N000000000000A" },
      "ts": "2026-12-04T06:28:10Z",
      "text": "The export button does nothing on Safari. Can you look?"
    }
  ]
}
```

이 메시지의 `trust`는 `relay`지만, `cites` 안의 사람 원문은 `cited`로 읽는다. 새 Orchestrator는 그 원문을 사람의 요청으로, Coordinator가 덧붙인 `goal`을 동료의 정리로 읽는다.
