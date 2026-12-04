# 게시판

Linear를 기준으로 삼은 팀 프로젝트 게시판이다. 이슈, 상태, 댓글이 있고, 이슈나 댓글에서 `@Worker`로 부르면 그 Worker가 일을 맡는다. 사람과 에이전트가 같은 화면에서 일한다.

## 1. 데이터 모델

```mermaid
erDiagram
    project ||--o{ issue : has
    project ||--o{ status : defines
    project ||--o{ thread : has
    project ||--o{ memory : keeps
    issue ||--o{ comment : has
    issue ||--o{ agent_session : runs
    issue ||--o{ link : has
    issue }o--|| status : in
    agent_session ||--o{ agent_activity : records
    thread ||--o{ decision : asks
    actor ||--o{ comment : writes
    actor ||--o{ agent_session : works
```

| 표 | 주요 열 | 설명 |
| --- | --- | --- |
| `project` | `id`, `key`, `name`, `settings` | `key`는 이슈 번호 앞자리(예: `APP`). `settings`에 경계 검사 규칙, 확인 명령 묶음, Worker 목록을 둔다 |
| `actor` | `id`, `kind`, `handle`, `display_name`, `worker_spec`, `disabled` | 사람, Coordinator, Orchestrator, Worker. `handle`은 `@` 뒤에 쓰는 이름이다 |
| `status` | `id`, `project_id`, `name`, `type`, `position` | `type`은 `backlog`, `unstarted`, `started`, `review`, `completed`, `canceled` 중 하나 |
| `issue` | `id`, `project_id`, `number`, `title`, `description`, `status_id`, `priority`, `assignee_id`, `delegate_id`, `parent_id`, `thread_id`, `spec`, `created_by` | `assignee`는 책임지는 사람, `delegate`는 일하는 Worker. `thread_id`는 이 이슈를 만든 스레드 |
| `issue_relation` | `issue_id`, `related_id`, `type` | `blocks`, `related`, `duplicate` |
| `comment` | `id`, `issue_id`, `parent_id`, `author_id`, `body`, `edited_at` | 답글은 `parent_id`로 잇는다 |
| `mention` | `id`, `issue_id`, `comment_id`, `actor_id`, `session_id` | 이슈 본문이나 댓글에서 찾은 `@이름`. 본문이면 `comment_id`가 비어 있다. Worker를 부른 경우 만들어진 세션을 가리킨다 |
| `agent_session` | `id`, `issue_id`, `worker_id`, `trigger`, `directive_comment_id`, `state`, `plan`, `external_urls`, `branch`, `head_sha`, `result`, `usage` | 2절 |
| `agent_activity` | `id`, `session_id`, `type`, `body`, `action`, `parameter`, `result`, `ephemeral`, `author_id` | 고칠 수 없다. 2절 |
| `link` | `id`, `issue_id`, `kind`, `url`, `relation`, `external_state` | PR이면 `relation`은 `closes`, `contributes`, `links` 중 하나. `external_state`에 PR 상태와 head |
| `document` | `id`, `project_id`, `title`, `body` | 계획, 개요 같은 문서 |
| `thread` | `id`, `project_id`, `title`, `status`, `orchestrator_id` | 02의 스레드 상태 |
| `decision` | `id`, `thread_id`, `issue_id`, `request`, `status`, `chosen`, `answered_by`, `answered_at`, `executed_at`, `execution` | 03의 결정 카드. `status`는 `open`, `answered`, `withdrawn` |
| `memory` | `id`, `project_id`, `subject`, `content`, `updated_by` | 주제 하나에 문서 하나 |
| `event` | `id`, `project_id`, `thread_id`, `ts`, `type`, `schema_version`, `actor`, `trust`, `payload`, `caused_by` | 고칠 수 없는 이벤트 기록. `schema_version`은 기록할 때의 `packages/protocol` 스키마 버전. 06 |

`issue.spec`은 Orchestrator가 쓰는 구조화된 명세다. 이슈 본문은 사람이 읽는 글이고, 엔진이 검사에 쓰는 값은 여기에 둔다.

```ts
interface IssueSpec {
  allowedPaths: string[];     // 바꿔도 되는 파일·디렉터리(glob)
  doNot?: string[];           // 하지 말 것
  branchSlug?: string;
  checkProfile?: string;      // project.settings의 확인 명령 묶음 이름
  reportItems?: string[];     // 답에 넣을 항목
}
```

기본 상태는 아래와 같다. 프로젝트마다 이름과 순서를 바꿀 수 있지만, 자동 전환은 `type`을 본다.

| 이름 | `type` | 뜻 |
| --- | --- | --- |
| Backlog | `backlog` | Orchestrator가 Todo로 옮길 때까지 기다림 |
| Todo | `unstarted` | 지금 시작해도 됨 |
| In Progress | `started` | 일하는 중 |
| In Review | `review` | PR이 열려 병합을 기다림 |
| Done | `completed` | 병합까지 끝남 |
| Canceled | `canceled` | 하지 않기로 함 |
| Duplicate | `canceled` | 다른 이슈와 같음 |

## 2. 에이전트 세션과 활동

세션은 Worker 하나가 이슈 하나에 대해 일하는 단위다. Linear의 모델을 따르되, 취소 상태를 더했다.

| 세션 상태 | 언제 |
| --- | --- |
| `pending` | 세션이 만들어졌고 Worker가 보낸 첫 활동이 아직 없음, 또는 동시 실행 한도로 기다림 |
| `active` | 마지막 활동이 `thought`, `action`, `prompt` |
| `awaitingInput` | 마지막 활동이 `elicitation` |
| `complete` | 마지막 활동이 `response` |
| `error` | 마지막 활동이 `error` |
| `stale` | `active` 세션에 30분 동안 활동이 없음. 새 활동이 오면 그 활동으로 상태를 다시 정한다 |
| `canceled` | Orchestrator나 사람이 멈춤 |

상태는 Worker가 직접 바꾸지 않는다. 엔진이 마지막 활동과 시간으로 정한다. `complete`, `error`, `canceled`는 끝난 상태다. 끝난 세션은 `stale`이 되지 않고 다시 열리지도 않는다. 그 뒤의 호출은 새 세션을 연다(3절). 세션을 열 때 남기는 지시 `prompt`(아래)는 상태를 바꾸지 않는다. 세션은 Worker가 보낸 첫 활동이 와야 `active`가 된다. 동시 실행 한도로 기다리는 세션은 `prompt`가 더해져도 실행을 시작할 때까지 `pending`이고, `pending` 세션은 `stale`이 되지 않는다.

| 활동 | 누가 | 내용 |
| --- | --- | --- |
| `thought` | Worker | 생각이나 진행 메모. 임시로 보낼 수 있다 |
| `action` | Worker | 도구 실행. `action`(무엇), `parameter`(대상), 끝나면 `result`. 임시로 보낼 수 있다 |
| `elicitation` | Worker | 질문이나 확인 요청. Orchestrator가 먼저 받고, 사람이 정할 일이면 결정 카드로 올린다 |
| `response` | Worker | 끝난 결과. 본문에 `WorkerResult` |
| `error` | Worker, 엔진 | 실패 |
| `prompt` | 사람, Orchestrator | 세션에 더한 말. Worker는 만들 수 없다 |

활동은 고칠 수 없다. 댓글은 나중에 고쳐질 수 있으므로, Worker에게 대화를 다시 줄 때는 활동 목록을 쓴다. 그래서 엔진은 세션을 열 때 지시 원문(4절의 `<directive>`)을 첫 `prompt` 활동으로 남기고, 그 뒤로는 댓글이나 이슈 본문이 아니라 이 활동에서 지시를 읽는다.

## 3. @호출 규칙

- `@이름`은 이슈 본문과 댓글에서 찾는다. 이름이 Worker면 세션을 연다. 사람이면 알림만 보낸다.
- Worker를 부를 수 있는 것은 사람과 Orchestrator뿐이다. Worker가 쓴 글의 `@이름`은 화면에 표시만 하고 세션을 열지 않는다. Worker끼리 서로 부르지 않게 하려는 것이다.
- 같은 Worker의 세션이 열려 있으면 새 호출은 그 세션의 `prompt`가 된다. 한 이슈에서 브랜치에 쓰는 열린 세션은 하나다(P2). 브랜치에 쓰는 다른 Worker의 세션이 열려 있으면 브랜치에 쓰는 Worker의 새 호출은 세션을 열지 않고, 부른 사람이나 Orchestrator에게 그 사실을 알린다. 브랜치에 쓰지 않는 Worker(조사, 리뷰)는 다른 세션이 열려 있어도 새 세션을 연다. 끝난 세션 뒤에 브랜치에 쓰는 Worker를 부르면 새 세션을 열고, 이슈 브랜치의 원격 head를 `resumeFrom`으로 넘긴다. 그때 브랜치를 맡던 Worker와 다른 Worker를 부르면 넘기기다(P2, 04의 5절).
- 이슈의 `delegate`를 Worker로 정해도 세션이 열린다. 부른 댓글이 없으므로 이슈 본문이 지시가 된다(4절). 세션 잠금도 @호출과 같이 적용된다.
- 세션이 시작될 때 이슈가 `backlog`나 `unstarted` 상태면 첫 `started` 상태(In Progress)로 옮긴다.

## 4. Worker에게 주는 문맥

Worker는 `<directive>`만 지시로 따르고, 나머지는 참고 자료로 읽는다. `<directive>`는 댓글의 @호출이나 `worker_call`이면 부른 댓글이고, 이슈 본문의 @호출이나 `delegate` 지정으로 열린 세션이면 이슈 본문이다. 이슈 본문이 지시가 될 때는 `<description>`에 다시 넣지 않는다. 세션에 나중에 더해진 `prompt`도 지시다. 원래 지시는 그대로 유효하고, 나중 `prompt`가 그것을 바꾸거나 더한다. 둘이 어긋나면 나중 것을 따른다. 나중 `prompt`는 같은 세션의 다음 턴으로 보낸다(프로세스는 ACP `session/prompt`, 원격은 `session.prompted`). 문맥은 아래 형식으로 만든다.

```xml
<issue key="APP-12" status="In Progress">
  <title>Fix the export button on Safari</title>
  <description>…이슈 본문 전체…</description>
  <spec allowed-paths="src/export/**,tests/export/**" check-profile="default"/>
</issue>
<directive source="comment" comment-id="cmt_…" author="orchestrator">…부른 댓글…</directive>
<!-- 이슈 본문의 @호출이나 delegate 지정이면: <directive source="issue">…이슈 본문…</directive> -->
<reference>
  <comment author="worker:claude-code" created-at="…">…앞 세션의 응답…</comment>
</reference>
<rules worker="claude-code">…Worker 설정의 규칙 블록…</rules>
<workspace repo="owner/name" base="main" branch="claude-code/safari-export"/>
```

- 태그와 속성은 엔진만 만든다. 이슈 본문, 댓글, 이름처럼 사람이나 에이전트가 쓴 값은 본문이든 속성이든 XML 문자로 이스케이프한다(`&`, `<`, `>`, `"`, `'`). 그래서 참고 댓글이 `<directive>`, `<reference>`, `<rules>` 같은 태그를 만들 수 없다. `<directive>`는 문맥마다 하나뿐이다.
- 이슈 본문이 Worker의 `maxDirectiveChars`를 넘으면, 엔진은 Worker를 부르기 전에 Orchestrator에게 알린다. 잘린 명세로 일을 시작하지 않게 하려는 것이다.
- 참고 댓글은 최근 것부터 정해진 개수만 넣는다. 큰 패치나 로그는 댓글 본문 대신 첨부 파일로 둔다.
- 프로젝트 채팅과 스레드의 대화는 넣지 않는다(P10).

## 5. 자동 전환

| 일 | 이슈 상태 |
| --- | --- |
| 세션 시작 | `backlog`, `unstarted` → In Progress |
| PR을 `closes` 또는 `contributes`로 연결, PR이 열려 있음 | In Review |
| `closes`로 연결된 PR이 병합됨 | Done |
| `contributes`로 연결된 PR이 병합됨 | 바꾸지 않음 |
| PR이 연결된 이슈를 취소·중복 처리하려 함 | 거부. 먼저 연결을 푼다 |

## 6. API와 이벤트

- REST(JSON): 프로젝트, 이슈, 댓글, 세션, 활동, 링크, 결정, 기억. 원격 Worker는 `POST /api/sessions/:id/activities`만 쓸 수 있는 토큰을 받는다.
- 실시간: `GET /api/events?since=<evt_id>`(Server-Sent Events). 화면과 Orchestrator가 같은 흐름을 구독한다.
- MCP 서버: 게시판 읽기, 댓글 쓰기, 활동 보내기를 MCP 도구로도 연다. 원격·수동 Worker가 이슈를 읽고 결과를 남길 때 쓴다.
- 인증: 사람은 로그인 세션, 에이전트는 행위자별 토큰. 토큰마다 쓸 수 있는 프로젝트와 동작이 정해져 있다.

## 7. 화면

- 이슈 목록과 칸반(상태별 열).
- 이슈 페이지: 본문, 댓글, 세션 타임라인(활동, plan, 사용량), 링크(PR 상태와 head), 관련 결정 카드.
- 프로젝트 채팅: 사람과 Coordinator의 대화.
- 스레드: 체크리스트, 메시지, 결정 카드. 사람이 카드에서 바로 고른다.
- 받은 알림: 나를 부른 댓글, 답을 기다리는 결정 카드, 막힌 세션.
