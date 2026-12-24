# 게시판

Linear를 기준으로 삼은 팀 프로젝트 게시판이다. 팀, 이슈, 상태, 태그, 댓글이 있고, 이슈나 댓글에서 `@worker`처럼 역할 이름으로 부르면 그 역할의 Worker가 일을 맡는다. 사람과 에이전트가 같은 화면에서 일한다.

## 1. 데이터 모델

```mermaid
erDiagram
    project ||--o{ team : has
    project ||--o{ thread : has
    project ||--o{ memory : keeps
    project ||--o{ model_assignment : sets
    team ||--o{ issue : owns
    team ||--o{ status : defines
    team ||--o{ label : defines
    issue ||--o{ comment : has
    issue ||--o{ agent_session : runs
    issue ||--o{ link : has
    issue ||--o{ issue_label : tagged
    label ||--o{ issue_label : on
    issue }o--|| status : in
    agent_session ||--o{ agent_activity : records
    thread ||--o{ decision : asks
    actor ||--o{ comment : writes
    actor ||--o{ agent_session : works
```

| 표 | 주요 열 | 설명 |
| --- | --- | --- |
| `project` | `id`, `name`, `settings` | 맨 위 단위. 저장소 하나와 Coordinator 하나를 가진다. `settings`에 저장소 주소, 브랜치 이름 틀(기본 `cow/<slug>`), 허용하는 병합 방식(기본 squash), 경계 검사 규칙, 확인 명령 묶음을 둔다 |
| `team` | `id`, `project_id`, `key`, `name` | `key`는 팀의 짧은 식별자다. 상태 목록과 태그는 팀이 가진다 |
| `actor` | `id`, `kind`, `handle`, `display_name`, `role_spec`, `disabled` | 사람, Coordinator, Orchestrator, Worker. Worker는 역할 하나이고 `role_spec`에 04의 `RoleSpec`을 둔다. `handle`은 `@` 뒤에 쓰는 이름이다(Worker는 역할 id) |
| `status` | `id`, `team_id`, `name`, `type`, `position` | `type`은 `backlog`, `unstarted`, `started`, `review`, `completed`, `canceled` 중 하나 |
| `label` | `id`, `team_id`, `name`, `color` | 태그 |
| `issue_label` | `issue_id`, `label_id` | 이슈와 태그를 잇는다 |
| `issue` | `id`, `team_id`, `number`, `title`, `description`, `status_id`, `priority`, `assignee_id`, `delegate_id`, `parent_id`, `thread_id`, `spec`, `created_by` | 이슈는 팀에 속하고, `number`는 프로젝트 안에서 매긴다. 표시 키는 프로젝트 키와 번호를 잇는다(예: `APP-12`). `assignee`는 책임지는 사람, `delegate`는 일하는 Worker. `thread_id`는 이 이슈를 만든 스레드 |
| `issue_relation` | `issue_id`, `related_id`, `type` | `blocks`, `related`, `duplicate` |
| `comment` | `id`, `issue_id`, `parent_id`, `author_id`, `body`, `edited_at` | 답글은 `parent_id`로 잇는다 |
| `mention` | `id`, `issue_id`, `comment_id`, `actor_id`, `session_id` | 이슈 본문이나 댓글에서 찾은 `@이름`. 본문이면 `comment_id`가 비어 있다. Worker를 부른 경우 만들어진 세션을 가리킨다 |
| `agent_session` | `id`, `issue_id`, `role_id`, `model`, `effort`, `trigger`, `directive_comment_id`, `state`, `plan`, `external_urls`, `branch`, `head_sha`, `result`, `usage` | 2절. `model`과 `effort`는 세션에 실제로 쓴 값이다 |
| `agent_activity` | `id`, `session_id`, `type`, `body`, `action`, `parameter`, `result`, `ephemeral`, `author_id` | 현재 Worker 도구 활동은 결과를 담아 생성하고 `activity.created`에도 결과를 실어 보낸다(2절) |
| `link` | `id`, `issue_id`, `kind`, `url`, `relation`, `external_state` | PR이면 `relation`은 `closes`, `contributes`, `links` 중 하나. `external_state`에 PR 상태와 head |
| `document` | `id`, `project_id`, `title`, `body` | 계획, 개요 같은 문서 |
| `thread` | `id`, `project_id`, `title`, `status`, `hidden`, `orchestrator_id` | 02의 스레드 상태. 저장된 `done`과 숨김 표시를 합쳐 API의 `hidden` 상태로 보여 준다 |
| `decision` | `id`, `thread_id`, `issue_id`, `request`, `status`, `chosen`, `answered_by`, `answered_at`, `executed_at`, `execution` | 03의 결정 카드. `status`는 `open`, `answered`, `withdrawn` |
| `memory` | `id`, `project_id`, `subject`, `content`, `updated_by` | 주제 하나에 문서 하나 |
| `model_assignment` | `id`, `project_id`, `target`, `model`, `effort`, `changed_by`, `changed_at` | 모델 배정(02의 R17). `target`은 `coordinator`, `orchestrator` 또는 역할 id다. Coordinator 배정의 `effort`는 늘 비어 있다. 바꿀 때마다 이전 값과 새 값이 이벤트 기록에 남는다 |
| `model_group` | `id`, `project_id`, `name`, `targets` | 사람이 정한 대상 묶음. 기본 묶음은 "Worker 전체"다. 기본 묶음은 id `workers`이고, 그때 등록된 역할 전부를 담으며, 고치거나 지울 수 없다. |
| `provider_account` | `id`, `project_id`, `provider`, `balance_source`, `last_balance`, `checked_at` | 모델 공급자 계정. `balance_source`는 `provider_api`(공급자 조회 API) 또는 `counted`(COW-harness가 센 사용량)다. 사용량과 비용은 이벤트 기록(`model.turn`)에서 모은다. 키는 여기에 두지 않는다(07의 2절) |
| `event` | `id`, `project_id`, `thread_id`, `ts`, `type`, `schema_version`, `actor`, `trust`, `payload`, `caused_by` | 고칠 수 없는 이벤트 기록. `schema_version`은 기록할 때의 `packages/protocol` 스키마 버전. 06 |

이슈를 만들 때 프로젝트의 다음 번호를 한 번 올린다. 팀을 기준으로 다시 번호를 매기지 않으며, 이 설명을 바로잡아도 기존 번호와 이슈 링크는 바뀌지 않는다.

Router는 깨우기 대상과 프로젝트별 연쇄 한도를 판정해 트리거 이벤트와 같은 트랜잭션에
`agent_wake` 행을 저장한다. 행은 에이전트·트리거 쌍으로 중복을 막고 시도 수와
대기·시작·종료 시각을 남긴다. 재시작 시 지원하는 대기는 재개한다. 실행 도중
중단된 행은 먼저 같은 에이전트·트리거·시도의 신뢰할 수 있는 완료 기록을 찾아
그 결과를 반영한다. 완료 기록이 없으면 같은 에이전트·트리거의 `tool.call`과
`model.turn`을 확인한다. 둘 다 없는 첫 시도만 한 번 다시 실행하며, 그 외에는
`agent.wake_interrupted`에 운영자 확인 필요를 기록하고 자동 실행하지 않는다.
지원하지 않는 트리거의 처리 규칙은 [02의 호환성 안내](02-architecture.md#review-history-and-forward-compatible-wakes)를 따른다.
종료 시 메모리 대기를 정리하되 미완료 행은 다음 시작에 복구하도록 남긴다.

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

기본 상태는 아래와 같다. 팀마다 이름과 순서를 바꿀 수 있지만, 자동 전환은 `type`을 본다.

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

세션은 Worker 역할 하나가 이슈 하나에 대해 일하는 단위다. 세션마다 쓴 모델과 effort가 남는다. Linear의 모델을 따르되, 취소 상태를 더했다.

| 세션 상태 | 언제 |
| --- | --- |
| `pending` | 세션이 만들어졌고 Worker가 보낸 첫 활동이 아직 없음, 또는 동시 실행 한도로 기다림 |
| `active` | 마지막 활동이 `thought`, `action`, `prompt` |
| `awaitingInput` | 마지막 활동이 `elicitation` |
| `complete` | 마지막 활동이 `response` |
| `error` | 마지막 활동이 `error` |
| `stale` | `active` 세션에 30분 동안 활동이 없음. 새 활동이 오면 그 활동으로 상태를 다시 정한다 |
| `canceled` | Orchestrator나 사람이 멈춤 |

상태는 Worker가 직접 바꾸지 않는다. 엔진이 마지막 활동과 시간으로 정한다. `complete`, `error`, `canceled`는 끝난 상태다. 끝난 세션은 `stale`이 되지 않고 다시 열리지도 않는다. 그 뒤의 호출은 새 세션을 연다(3절). 단, 인증된 읽기 세션의 재시작 복구로 끝난 `error`가 마지막 상태 변경이고 사람이 재개를 승인한 경우, 원본 연결·슬롯 확보·시스템의 재개 활동을 한 트랜잭션에서 기록하면서 `active`로 다시 열 수 있다. 세션을 열 때 남기는 지시 `prompt`(아래)는 상태를 바꾸지 않는다. 세션은 Worker가 보낸 첫 활동이 와야 `active`가 된다. 동시 실행 한도로 기다리는 세션은 `prompt`가 더해져도 실행을 시작할 때까지 `pending`이고, `pending` 세션은 `stale`이 되지 않는다.

슬롯이 비거나 서버가 다시 시작될 때, 엔진은 보내지 않은 Worker 예약을 역할별 동시 실행 한도와 이슈 잠금 안에서 예약 순서대로 처리한다. 멘션과 직접 호출에 같은 경로를 쓰고, 대기 중 받은 후속 지시는 시작이 확인된 뒤 순서대로 전달한다. 이미 전송됐을 수 있는 시작이나 지시는 다시 보내지 않는다. 시작 증거가 저장된 예약은 재시작 뒤에도 시작 완료로 정산한다.

| 활동 | 누가 | 내용 |
| --- | --- | --- |
| `thought` | Worker | 생각이나 진행 메모. 임시로 보낼 수 있다 |
| `action` | Worker | 도구 실행. `action`(무엇), `parameter`(대상), 실행 결과인 `result`를 담는다 |
| `elicitation` | Worker | 질문이나 확인 요청. Orchestrator가 먼저 받고, 사람이 정할 일이면 결정 카드로 올린다 |
| `response` | Worker | 끝난 결과. 본문에 `WorkerResult` |
| `error` | Worker, 엔진 | 실패 |
| `prompt` | 사람, Orchestrator | 세션에 더한 말. Worker는 만들 수 없다 |

현재 Worker 실행 경로는 도구 실행 결과를 포함해 활동을 만들고, 같은 결과를 `activity.created`에도 남긴다. 데이터 계층의 `completeAction`은 아직 비어 있는 결과를 한 번 채우고 `session.action_completed`를 기록하지만, 현재 제품 실행 경로에서는 호출하지 않는다. 댓글은 나중에 고쳐질 수 있으므로, Worker에게 대화를 다시 줄 때는 활동 목록을 쓴다. 그래서 엔진은 세션을 열 때 지시 원문(4절의 `<directive>`)을 첫 `prompt` 활동으로 남기고, 그 뒤로는 댓글이나 이슈 본문이 아니라 이 활동에서 지시를 읽는다.

## 3. @호출 규칙

- `@이름`은 새 이슈의 본문과 새 댓글에서 찾는다. 이름은 ASCII 대소문자를 구분하지 않으며 코드 블록·코드 스팬·이메일 안의 표기는 무시한다. 한 글에서 같은 역할은 한 번만 처리한다. 이름이 Worker 역할이면 세션을 열고, 프로젝트 멤버이면 알림만 남긴다. @호출로 연 세션의 모델과 effort는 역할의 배정값이다.
- Worker를 부를 수 있는 것은 사람과 Orchestrator뿐이다. Worker가 쓴 글의 `@이름`은 화면에 표시만 하고 세션을 열지 않는다. Worker끼리 서로 부르지 않게 하려는 것이다.
- 같은 역할의 세션이 열려 있으면 새 호출은 그 세션의 `prompt`가 된다. @호출과 `delegate` 지정은 모델과 effort를 고르지 않으므로 그 세션의 모델과 effort를 그대로 쓰고, 그사이 배정이 바뀌었어도 `conflict`가 아니다(02의 R17). 한 이슈에서 브랜치에 쓰는 열린 세션(worker)은 하나다(P2). 브랜치에 쓰지 않는 역할(explore, search, demo tester)은 다른 역할의 세션이 열려 있어도 새 세션을 연다. 짝 브랜치가 한 번도 푸시되지 않았을 때 explore와 demo tester가 기다리는 예외는 02의 R9를 따른다. 끝난 세션 뒤에 worker를 부르면 새 세션을 열고, 앞 세션의 마무리가 끝난 뒤 이슈 브랜치의 원격 head를 `resumeFrom`으로 넘긴다. 앞 세션과 다른 모델이어도(넘기기) 같은 브랜치를 이어 쓴다(P2, 04의 5절).
- 이슈의 `delegate`를 Worker로 정해도 세션이 열린다. 부른 댓글이 없으므로 이슈 본문이 지시가 된다(4절). 세션 잠금도 @호출과 같이 적용된다.
- Worker가 실행 시작을 수락하거나 대기 중이던 세션의 첫 활동이 기록될 때, 이슈가 `backlog`나 `unstarted`이면 팀의 첫 `started` 상태로 옮긴다. 시작 대기·거절·미확인만으로는 상태를 옮기지 않는다.

## 4. Worker에게 주는 문맥

Worker는 `<directive>`만 지시로 따르고, 나머지는 참고 자료로 읽는다. `<directive>`는 댓글의 @호출이나 `worker_call`이면 부른 댓글이고, 이슈 본문의 @호출이나 `delegate` 지정으로 열린 세션이면 이슈 본문이다. 이슈 본문이 지시가 될 때는 `<description>`에 다시 넣지 않는다. 세션에 나중에 더해진 `prompt`도 지시다. 원래 지시는 그대로 유효하고, 나중 `prompt`가 그것을 바꾸거나 더한다. 둘이 어긋나면 나중 것을 따른다. 나중 `prompt`는 같은 세션의 다음 턴으로 보낸다(내장 루프는 다음 모델 요청에 더한다. 다음 버전의 바깥 에이전트는 04의 8절). 문맥은 아래 형식으로 만든다.

```xml
<issue key="APP-12" status="In Progress">
  <title>Fix the export button on Safari</title>
  <description>…이슈 본문 전체…</description>
  <spec allowed-paths="src/export/**,tests/export/**" check-profile="default"/>
</issue>
<directive source="comment" comment-id="cmt_…" author="orchestrator">…부른 댓글…</directive>
<!-- 이슈 본문의 @호출이나 delegate 지정이면: <directive source="issue">…이슈 본문…</directive> -->
<reference>
  <comment author="worker:explore" created-at="…">…앞 세션의 응답…</comment>
</reference>
<rules role="worker">…역할 설정의 규칙 블록…</rules>
<workspace repo="owner/name" base="main" branch="cow/safari-export"/>
```

- 태그와 속성은 엔진만 만든다. 이슈 본문, 댓글, 이름처럼 사람이나 에이전트가 쓴 값은 본문이든 속성이든 XML 문자로 이스케이프한다(`&`, `<`, `>`, `"`, `'`). 그래서 참고 댓글이 `<directive>`, `<reference>`, `<rules>` 같은 태그를 만들 수 없다. `<directive>`는 문맥마다 하나뿐이다.
- 이슈 본문이 역할의 `maxDirectiveChars`를 넘으면, 엔진은 Worker를 부르기 전에 Orchestrator에게 알린다. 잘린 명세로 일을 시작하지 않게 하려는 것이다.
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

PR 자동 전환은 저장소에서 상태를 확인한 PR 연결에만 적용한다. 새 연결 또는 PR 상태 전환 때만 같은 팀의 상태로 옮기며, 연결을 확인하는 도중이나 자동 이동 이후에 사람이 이슈 상태를 바꾸면 이후 PR 확인이 그 변경을 덮지 않는다. 이전 버전에서 연결한 PR은 상태 변경 기준이 없으면 자동 전환하지 않는다.

## 6. API와 이벤트

- REST(JSON): 프로젝트, 팀, 이슈, 태그, 댓글, 세션, 활동, 링크, 결정, 기억, 모델 배정. 다음 버전의 원격 에이전트(04의 8.2)는 `POST /api/sessions/:id/activities`만 쓸 수 있는 토큰을 받는다.
- 실시간: 화면은 `GET /api/projects/:projectId/events`(Server-Sent Events)를 구독한다.
  재개할 이벤트 ID는 `Last-Event-ID` 헤더 또는 `since` 쿼리로 받으며, 둘 다 있으면
  헤더가 우선이다. 해당 프로젝트의 이벤트만 재개 지점으로 쓸 수 있다.
  Orchestrator의 깨우기는 같은 이벤트 기록을 엔진 안에서 구독해 처리한다.
- MCP 서버: 게시판 읽기, 댓글 쓰기, 활동 보내기를 MCP 도구로도 연다. 다음 버전의 원격·수동 에이전트가 이슈를 읽고 결과를 남길 때 쓴다.
  현재: 읽기 도구 3개만, 기본 꺼짐, 쓰기는 다음 단계. MCP 2026-07-28 전용이며 옛 `initialize` 클라이언트는 아직 지원하지 않는다. MCP 조회는 접근 권한이 없는 프로젝트와 없는 프로젝트를 구별하지 않는다.
- 인증: 사람은 로그인 세션, 에이전트는 행위자별 토큰. 토큰마다 쓸 수 있는 프로젝트와 동작이 정해져 있다.

모델 차례 이벤트(`model.turn`)의 `inputSha`는 SDK가 준비해 어댑터로 넘긴 시스템 프롬프트, 메시지, 도구 정의와 모델 설정에서 자격 증명 및 전송 메타데이터를 제거한 정규 JSON의 SHA-256이다. 별도 SQLite 표가 해시마다 JSON을 한 번만 저장하므로 게시판 상태가 바뀌어도 기록 당시 모습을 서버 내부에서 조회할 수 있다. 스냅샷은 이를 참조하는 이벤트와 한 트랜잭션에 기록하며, 취소된 차례에는 저장하지 않는다. 캡처나 저장이 실패하면 입력 내용 없는 경고 이벤트만 추가되며 모델 호출은 계속된다. 스냅샷은 SQLite DB와 그 백업에만 남고 API·SSE·화면·학습 데이터로 노출되지 않는다. 자유 텍스트의 가림은 탐지 규칙에 따른 것이므로 규칙 밖의 비밀값은 남을 수 있다. 현재 스냅샷 행의 정리·만료 경로나 용량 상한이 없어 같은 SQLite DB에 계속 쌓인다. 스키마 v15 이상으로 마이그레이션한 뒤에는 이전 바이너리만으로 롤백할 수 없으며, 이전 바이너리로 돌아가려면 마이그레이션 전 백업을 복원해야 한다.

### 응답 모양

모든 경로는 사람의 Bearer 토큰과 해당 프로젝트의 멤버 권한이 필요하다. 오류 응답은 `{ error: { code, message, retryable } }`이다. 잘못된 입력은 400, 멤버가 아니면 403, 해당 범위에 대상이 없으면 404다. 204 응답에는 본문이 없다.

웹 UI의 기본값인 ‘이 탭에 기억’은 브라우저 저장소를 사용할 수 있을 때 사람의 Bearer 토큰을 탭의 `sessionStorage`에 저장한다. 연결 화면에서 ‘메모리에만’을 고르면 저장된 연결 정보를 지우고 토큰을 메모리에만 두므로 새로고침 후 연결 정보를 다시 입력해야 한다. 자세한 운영 안내는 [배포 안내](../../deploy/README.md)를 참고한다.

목록의 `limit`은 기본 50, 최대 200이다. 다음 페이지가 있으면 `nextCursor`를 다음 요청의 `cursor`로 넘긴다. 마지막 페이지에서는 `nextCursor`가 `null`이다. 이슈 목록의 커서는 번호(내림차순, 마지막 번호 제외)다. 관계·링크 등 다른 목록의 커서는 불투명한 문자열이므로 받은 `nextCursor`를 해석하거나 변경하지 않고 그대로 보낸다.

| 경로 | 상태 코드 | 응답 필드 |
| --- | --- | --- |
| `GET /api/projects/:projectId/teams` | 200 | `teams`, `nextCursor` |
| `POST /api/projects/:projectId/teams` | 201 | `team` |
| `PATCH /api/teams/:teamId/statuses/:statusId` | 200 | `status` |
| `PUT /api/teams/:teamId/statuses` | 200 | `statuses` |
| `GET /api/teams/:teamId/labels` | 200 | `labels`, `nextCursor` |
| `POST /api/teams/:teamId/labels` | 201 | `label` |
| `GET /api/projects/:projectId/issues` | 200 | `issues`, `nextCursor` |
| `POST /api/projects/:projectId/issues` | 201 | `issue`, 위임을 처리했으면 `dispatch`, Worker 멘션을 처리했으면 `mentionDispatches` |
| `GET /api/issues/:issueId` | 200 | `issue` |
| `PATCH /api/issues/:issueId` | 200 | `issue`, 위임을 처리했으면 `dispatch` |
| `PATCH /api/issues/:issueId/status` | 200 | `issue` |
| `GET /api/issues/:issueId/labels` | 200 | `labels`, `nextCursor` |
| `PUT /api/issues/:issueId/labels` | 200 | `labels` |
| `GET /api/issues/:issueId/relations` | 200 | `relations`, `nextCursor` |
| `POST /api/issues/:issueId/relations` | 201 | `relation` |
| `DELETE /api/issues/:issueId/relations/:relatedId/:type` | 204 | 없음 |
| `GET /api/issues/:issueId/comments` | 200 | `comments`, `nextCursor` |
| `POST /api/issues/:issueId/comments` | 201 | `comment`, Worker 멘션을 처리했으면 `mentionDispatches` |
| `PATCH /api/comments/:commentId` | 200 | `comment` |
| `GET /api/issues/:issueId/sessions` | 200 | `sessions`, `nextCursor` |
| `GET /api/sessions/:sessionId` | 200 | `session` |
| `GET /api/sessions/:sessionId/activities` | 200 | `activities`, `nextCursor` |
| `GET /api/issues/:issueId/links` | 200 | `links`, `nextCursor` |
| `POST /api/issues/:issueId/links` | 201 새 링크, 200 같은 URL 갱신 | `link` |
| `PATCH /api/links/:linkId` | 200 | `link` |
| `DELETE /api/links/:linkId` | 204 | 없음 |
| `GET /api/projects/:projectId/documents` | 200 | `documents`, `nextCursor` |
| `POST /api/projects/:projectId/documents` | 201 | `document` |
| `GET /api/documents/:documentId` | 200 | `document` |
| `PATCH /api/documents/:documentId` | 200 | `document` |
| `GET /api/projects/:projectId/memory` | 200 | `subjects`, `nextCursor` |
| `GET /api/projects/:projectId/memory/:subject` | 200 | `memory` |
| `GET /api/issues/:issueId/mentions` | 200 | `mentions`, `nextCursor` |
| `GET /api/projects/:projectId/inbox` | 200 | `mentions`, `nextCursor`; `view=all`이면 통합 `items`, `nextCursor` |

| 객체 | 필드 |
| --- | --- |
| `team` | `id`, `projectId`, `key`, `name`, `createdAt`, `statuses` |
| `status` | `id`, `projectId`, `teamId`, `name`, `type`, `position` |
| `label` | `id`, `teamId`, `name`, `color`, `createdAt` |
| `issue` | `id`, `projectId`, `teamId`, `number`, `key`, `title`, `description`, `statusId`, `priority`, `assigneeId`, `delegateId`, `parentId`, `threadId`, `spec`, `branch`, `createdBy`, `createdAt`, `updatedAt` |
| `relation` | `issueId`, `relatedId`, `type`, `createdAt` |
| `comment` | `id`, `issueId`, `parentId`, `authorId`, `body`, `createdAt`, `editedAt` |
| `session` | `id`, `issueId`, `workerId`, `roleId`, `model`, `effort`, `trigger`, `directiveCommentId`, `state`, `writes`, `branch`, `headSha`, `finalizedAt`, `result`, `createdAt`, `lastActivityAt`, `updatedAt` |
| `activity` | `id`, `sessionId`, `authorId`, `type`; 종류에 따라 `body` 또는 `action`, 선택 필드 `parameter`, `result`, `ephemeral` |
| `dispatch` | `status`(`started`, `prompted`, `pending`, `failed`, `unknown`), `sessionId`; `failed` 또는 `unknown`이면 `error: { code, message }` |
| `link` | `id`, `issueId`, `kind`, `url`, `relation`, `externalState`, `createdAt`, `updatedAt` |
| `document` | `id`, `projectId`, `title`, `body`, `createdBy`, `createdAt`, `updatedAt` |
| `mention` | `id`, `issueId`, `commentId`, `actorId`, `sessionId`, `createdAt` |

팀 상태 이름 변경 본문은 `{ name }`이다. 앞뒤 공백을 제거하며 같은 팀의 중복 이름을 거절한다. 순서 변경 본문은 `{ statusIds }`이며 해당 팀의 모든 상태 ID를 한 번씩 담는다. 이름과 순서를 바꿔도 상태 ID·유형과 이슈의 상태는 유지된다. 표시 순서는 화면에만 영향을 주며, 팀을 옮길 때 같은 유형의 상태는 시드된 기본값을 우선하고, 없으면 상태 ID 순서로 정한다. `issue.team_statuses_updated` 이벤트에는 팀 ID와 변경 전후의 상태 ID·이름·순서를 기록한다.

이슈 목록은 `teamId`, `statusIds`, `labelIds`, `assigneeId`, `delegateId`, `text`를 받는다. 상태와 태그는 반복 매개변수나 쉼표로 구분한다. 상태 변경 본문은 `{ statusId }`, 태그 교체 본문은 `{ labelIds }`다. 관계 조회는 양쪽 방향을 반환하며, 삭제 경로에는 반환된 행의 `issueId`, `relatedId`, `type`을 순서대로 넣는다. 링크 수정 본문은 `{ externalState }`다.

위임으로 새 세션을 만들 때만 이슈와 세션, 처음 지시를 담은 `prompt` 활동을 함께 기록한다. 이미 열린 세션에는 새 세션이나 첫 활동을 만들지 않고, 커밋 뒤 후속 지시를 보내 받아들여지면 `dispatch.status: "prompted"`를 돌려준다. 새 세션의 빈 첫 지시는 허용하지만, 기존 세션에 보낼 지시가 비어 있으면 이슈 수정도 커밋하지 않는다.

Worker가 시작 또는 후속 지시를 거부해도 이미 기록한 이슈는 201 또는 200으로 돌려주고, `dispatch` 오류에 내부 원문을 넣지 않는다. 가장 최근 거부가 게이트웨이에서 확인되어 기록된 경우에만 같은 `delegateId`를 다시 보내면 해당 동작을 재시도한다. 확실하지 않은 통신 오류만으로는 거부로 기록하지 않는다. 시작이나 후속 지시의 수락 여부가 확인되지 않으면 `dispatch.status: "unknown"`으로 표시한다. 시작 여부를 확인하지 못한 세션은 정상적인 취소나 종료까지 열린 세션으로 세며 자동으로 다시 시작하지 않는다. 위임을 시작하거나 추가 지시를 보내지 않은 응답에는 `dispatch`가 없다.

댓글과 링크는 생성 시각과 ID 순으로 페이지를 나눈다. 링크의 `nextCursor`는 위치를 담은 불투명한 값이며, 마지막으로 읽은 링크가 삭제되어도 다음 페이지에 사용할 수 있다.

받은 알림 기본 조회는 현재 사용자를 대상으로 저장된 멘션만 돌려준다. `view=all`은 멘션에 더해 소유자의 열린 결정과 사람이 입력할 때까지 멈춘 Worker 세션을 최신순으로 돌려준다. 각 항목에는 종류, 생성 시각, 연결된 이슈와 스레드, 그리고 해당하는 경우 짧은 대기 사유가 있다. 통합 목록의 커서는 마지막 항목이 사라져도 정렬 경계에서 이어진다. 활동은 기본적으로 임시 항목을 빼며, `includeEphemeral=true`로 포함할 수 있다. 세션과 활동은 사람 API에서 조회만 지원한다. 세션 조회와 프로젝트 이벤트의 `payload.sessionState`는 같은 시계와 마지막 활동 시각으로 현재 상태를 계산한다. 이벤트의 원래 기록은 그대로 두며, 활동이 없다고 새 이벤트를 만들지는 않는다.

이슈·댓글 생성의 같은 요청을 재시도할 때는 처음 보낸 `Idempotency-Key` 헤더를 그대로 보낸다. Orchestrator 도구는 `idempotencyKey`를 사용한다. 동일 작성자와 경로에서 같은 키·입력이면 같은 글과 그 글에 기록된 처리 결과를 돌려주며, 입력이 다르면 409로 거부한다. 키가 없는 별개의 글은 본문이 같아도 합치지 않는다. Worker 응답을 기다리다가 재시도했으면 확인 전 결과는 `unknown`이다. 이 경우에도 같은 글의 세션이나 프롬프트를 다시 보내지 않는다.

`mentionDispatches`는 역할 및 멘션 ID와 `dispatch` 결과를 담는다. 호출을 준비할 수 없으면 `denied`와 오류 코드가 들어간다. 결과는 `issue.mention_dispatched` 이벤트에도 기록하며 내부 오류 원문은 보내지 않는다. 호출이 실패해도 작성한 글은 유지된다. 글 수정은 Worker를 호출하지 않는다. 이슈를 만들 때 `delegateId`와 본문의 멘션이 같은 역할을 가리키면 한 번만 호출한다.

게이트웨이 전송 가능 여부를 각 예약에 따로 기록한다. 전송 직전 표시가 남은 채 서버가 중단되면 결과를 확인할 수 없으므로 같은 세션 시작이나 프롬프트를 다시 보내지 않는다. 서버 시작과 같은 키 재시도는 전송 표시가 없는 예약만 이어서 처리하며, 다른 세션의 최종화나 실행 슬롯을 기다리던 예약은 사유를 남기고 안전하게 해제할 수 있다. 런타임이 없는 세션에는 후속 프롬프트를 전달한 것으로 기록하지 않는다.

새 스키마로 연 SQLite DB는 이전 엔진이 열 수 없다. 이전 버전으로 되돌릴 때는 업그레이드 전 백업을 복원해야 하며, 전환 뒤 발생한 변경이 백업에 없을 수 있다.

프로젝트의 Memory 화면은 읽기 전용이다. 목록의 `limit`과 `cursor`로 주제를
페이지 단위로 조회한다. 상세 응답의 `memory`에는 에이전트의 `memory_read`와
같은 가림을 적용한 `subject`, `content`, 필요한 경우 `decisionMemoryProvenance`가
포함된다. 비멤버와 없는 프로젝트·주제에는 같은 404를 반환한다.

### 병합 결정 검토

`GET /api/decisions/:decisionId/merge-review`는 프로젝트 소유자만 호출할 수 있다. 응답은 `decisionId`, `pinnedHeadSha`(카드에 고정한 값), `currentHeadSha`, `baseSha`, `headChanged`, `mergeable`, `checks`, `files`, `truncated`를 돌려준다. 검사는 `{ name, state }`이며 상태는 `passed`, `failed`, `pending`이다. 로컬 호스트는 빈 검사 목록을 반환한다.

파일마다 `path`, `status`, `additions`, `deletions`, `patch`, `patchTruncated`가 있다. 이름을 바꾼 파일은 `previousPath`도 있다. 패치가 없으면 `patch`는 `null`이다. 최대 파일 200개, 파일당 패치 16 KiB, 전체 패치 128 KiB이며 일부를 잘랐으면 `truncated`가 참이다.

파일과 검사 결과는 응답의 `currentHeadSha`에 해당한다. 카드의 head와 다르면 `headChanged`가 참이고 `mergeable`은 거짓이다. 저장소 호스트에서 병합 가능 여부를 아직 알 수 없으면 `mergeable`은 `null`이다. 조회는 카드에 답하거나 병합하지 않는다. 저장소를 읽은 뒤 카드 자격을 다시 확인한다. GitHub 파일 목록과 패치는 고정된 base/head 커밋 비교에서만 읽으며, 읽는 중 두 리비전 중 하나가 바뀌면 다시 읽어야 한다. 파일과 검사를 같은 head로 맞출 수 없으면 409를 돌려준다.

앞선 병합의 결과가 확인되지 않으면 `reconciliationRequired`가 참이고 `mergeable`은 거짓이다. 해당 카드를 다시 실행하면 호스트의 PR 상태만 읽는다. 병합 커밋의 증거로 실제 병합한 head가 승인된 SHA와 일치할 때만 기존 결정을 마무리한다. Local Git은 저장된 병합 기록을, GitHub는 일반 병합 커밋의 두 번째 부모를 확인한다. 다른 리비전이 병합되었거나 squash/rebase 등 정확한 head를 확인할 수 없으면 사람 확인 상태로 두며 새 검토를 요청하지 않는다. 호스트가 쓰기 이전 거부를 확정한 경우에는 재조정 없이 같은 승인 카드로 다시 자격을 검사한다.

줄 댓글은 `GET|POST /api/decisions/:decisionId/merge-review/comments`에서
소유자만 읽고 쓸 수 있다. 쓰기는 결정 카드와 `baseSha`, `headSha`,
파일 경로, `old|new` 쪽, 줄 번호가 현재 검토의 표시 가능한 패치와
일치해야 한다. 다른 리비전의 줄에 자동으로 옮기지 않는다. 읽기는
최신 25개를 표시하고 `before` 커서로 이전 기록을 읽는다. 같은 작성
요청은 `Idempotency-Key`로 안전하게 재시도할 수 있다. 새 글은
`decision.diff_comment_created`로 기록되고 해당 스레드의 Orchestrator만
깨운다. Worker 호출이나 저장소 호스트 댓글을 만들지 않는다. 완료되거나 숨겨진 스레드에는 새 줄 댓글을 남길 수 없고, 거절을 감사 기록에 남긴다. 이전에 접수되어 대기 중인 깨우기는 명시적으로 재개할 때까지 기다린다.

## 7. 화면

- 이슈 목록과 칸반(상태별 열). 팀과 태그로 거른다.
- 이슈 페이지: 본문, 댓글, 세션 타임라인(활동, plan, 사용량), 링크(PR 상태와 head), 관련 결정 카드. 세션을 펼치면 사용량을 시간순으로 조회하며, 페이지를 모두 읽기 전까지 합계는 읽은 호출 기준으로 표시한다.
- 프로젝트 채팅: 사람과 Coordinator의 대화.
- 스레드: 체크리스트, 메시지, 결정 카드. 사람이 카드에서 바로 고른다.
- 받은 알림: 나를 부른 댓글, 소유자 답을 기다리는 열린 결정 카드, 사람의 입력을 기다리는 `awaitingInput` 세션. 이슈가 없는 스레드 결정은 해당 스레드로 연결한다. 단순 지연·동시 실행 한도로 대기하는 세션은 표시하지 않는다.
- 모델·사용량: 대상(Coordinator, Orchestrator, 역할)마다 배정된 모델과 effort를 보고 바꾼다. 개별, 그룹, 전체, 특정 모델을 다른 모델로 바꿀 수 있다(02의 R17). effort를 지원하지 않는 모델은 "지원 안 함"으로 보인다. 기간별 사용량과 비용, 공급자별 잔액, 오류 목록을 보여 주고, 오류마다 출처(모델 공급자, Worker 도구, 저장소 호스트, 게시판·엔진)를 붙인다. 기간별 집계는 최신 모델 호출 기록 최대 2,048건을 읽고, 초과하면 부분 결과와 기간을 줄이라는 안내를 표시한다.

화면을 어떻게 배치할지(대시보드, 보기 전환)는 따로 정한다. 이 절은 화면에 들어갈 것의 목록이다.

### 7.1 프로젝트 예산 설정과 알림

**구현됨:** Models의 Project budget에서 소유자가 현재 집계와 중단 여부를 확인하고 주기·단위·한도를 저장한다. 저장은 마지막으로 읽은 설정과 일치할 때만 허용하며, 다른 정책이나 기록된 중단을 바꾸지 않는다.

아래 정책 편집·알림·상향 제안·세션 재개는 구현 예정이다.

- 같은 프로젝트 예산 화면에서 주기·단위·한도, 여러 알림 비율, 별도 최대 비율을 설정한다. 중단 모드는 기본 Soft-Stop과 명시적으로 선택하는 Hard-Stop 중 하나다. 역할별 한도와 공급자 잔액은 별도 영역이며 이 설정에서 바뀌지 않는다.
- 알림에는 도달한 비율, 확정 사용량과 추정 불확실성, 새 한도·차액, 제안의 응답 기한을 보여 준다. 권한이 있는 사람만 “상향하기”로 표시된 값을 적용할 수 있다. 신청이 만료되거나 설정이 바뀌면 적용하지 않고 최신 제안을 보여 준다. 부분 집계 또는 비용 미상으로 신뢰할 수 있는 제안이 없으면 버튼을 표시하지 않는다.
- 프로젝트와 해당 이슈·세션에 중단 사유와 미확인 실행을 표시한다. 예산 중단 요청 후 활성 Worker와 Runner의 종료가 확인되면 **예산으로 멈춤(보존·재개 가능)**으로 표시한다. 종료를 확인하지 못했으면 중단 요청 중으로 남기고 재개를 허용하지 않는다. 같은 세션 ID, 작업 공간·중간 작업물과 체크포인트를 보존하는 새 비종료 상태이며 일반 취소인 `canceled`는 기존대로 재개할 수 없는 종료 상태다.
- 예산 상향과 “재개”는 별도 조작이다. 프로젝트에서 해당 세션의 재개 권한이 있는 사람이 명시적으로 선택한 경우에만, 엔진이 현재 프로젝트 예산·해당 역할 제한, 이전 Worker·Runner 실행의 종료, 동일 작업 공간의 소유권·접근 권한과 체크포인트를 다시 확인한 뒤 같은 세션을 이어 간다. 조건에 맞지 않으면 이유를 표시하고 보존 상태를 유지하며, 결과가 불명확한 실행은 자동으로 다시 보내지 않는다. 규칙과 상태 전이는 [Worker 어댑터 6절](04-worker-adapter.md#6-감시와-한도)을 따른다.
- 출력 상한으로 보호할 수 없는 경우에는 이미 진행 중인 호출의 사용량이 예산을 넘길 수 있음을 표시한다. 여러 호출이면 추가 사용량을 합산하고, 확정된 초과분과 아직 비용이 미상인 호출을 구분한다. Hard-Stop이 이미 발생한 비용을 취소한다고 안내하지 않는다.

엔진은 DB 단독 lease를 획득한 뒤에만 이전 실행의 깨우기를 회수한다. 결정 답변은 별도 outbox에서 처리한다. 깨우기 실행이 끝나면 같은 시도의 완료 이벤트를 먼저 기록한다. 일시적인 SQLite 잠금에는 완료 기록만 짧게 재시도한다. 재시작 시 running 행에 같은 시도의 완료 이벤트가 있으면 그 결과를 반영하고 다시 실행하지 않는다. 완료 이벤트 없이 `tool.call` 또는 `model.turn`이 있으면 운영자 확인으로 보낸다. 둘 다 없는 첫 시도만 한 번 재시도한다.

종료 시 새 실행을 막고, 이미 시작된 깨우기와 내장 Worker 취소에 같은 5초 기한을 적용한다. DB를 닫기 전까지 커밋되는 메시지는 깨우기 행을 남긴다. lease를 놓기 전에 Worker 작업 공간 호출을 차단한다. 이미 요청한 외부 효과(예: 저장소 호스트에 보낸 `pr_open` 또는 실행 중인 러너 요청)의 완료나 결과 기록은 보장하지 않는다. 재시작 시 Worker 준비 단계에서 멈췄다면 러너가 해당 세션의 작업 공간 부재와 실행 프로세스 0개를 모두 확인한 경우에만 잠금을 해제한다. 준비가 아직 작업 공간을 만들 수 있거나 상태가 불확실하면 부재로 간주하지 않고 잠금을 유지한다.

깨우기 마이그레이션 이후 이전 엔진으로 되돌리려면 업그레이드 전 DB 백업을 복원한다.
