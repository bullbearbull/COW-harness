# 아키텍처 구조도

기준 커밋: `51613600d99e2485015d6d08a836c034c1d115df933e2cff5a522fcd22b3870f`

이 기준에 들어 있는 실행 경로와 스키마를 보여 준다. 구현되지 않은 목표를 실제 실행 경로로 연결하지 않는다.

## 1. 배포 구성

기본 Compose는 웹 빌드 결과와 API를 하나의 Server 이미지에 담아 호스트 루프백의 8080에서만 공개한다. Runner의 8788은 호스트에 게시하지 않고 내부 네트워크 `runner-link`에서 Server와 통신하며, Server만 외부 Model API와 설정된 GitHub 저장소 호스트에 접근한다. SQLite와 Runner 작업공간은 서로 다른 이름 있는 볼륨에 둔다.

```mermaid
flowchart LR
  Browser["브라우저"] -->|"호스트 127.0.0.1:8080"| Server["Server :8080 · 웹 정적 파일 · API"]
  Server -->|"default 네트워크 · HTTP(S)"| ModelAPI["외부 Model API"]
  Server -->|"default 네트워크 · HTTPS"| GitHub["GitHub 저장소 호스트"]
  Server -->|"runner-link (internal) · 기본 HTTP"| Runner["Runner :8788 · 호스트 미게시"]
  Server --> Data["data → /data · cow.db"]
  Runner --> Workspaces["workspaces → /runner-data · workspaces/"]
```

| 노드 | 근거 코드 |
| --- | --- |
| Browser | `deploy/docker-compose.yml`의 호스트 바인딩, `apps/server/src/web-static.ts` |
| Server | `deploy/Dockerfile.server` (별도 Web 빌드 단계 포함), `apps/server/src/main.ts` |
| Runner | `deploy/Dockerfile.runner`, `apps/runner/src/main.ts`, `deploy/docker-compose.yml`의 runner 서비스 |
| Data | `deploy/docker-compose.yml`의 data 마운트와 COW_DATABASE, `apps/server/src/db/open.ts` |
| Workspaces | `deploy/docker-compose.yml`의 workspaces 마운트와 COW_RUNNER_ROOT |
| ModelAPI | `apps/server/src/models/connector.ts`, `apps/server/src/models/paygo.ts` |
| GitHub | `apps/server/src/repositories/configured-host.ts`, `packages/repo-host/src/github.ts` |

## 2. 워크스페이스 패키지 의존성

화살표는 가져오는 쪽에서 가져오는 대상으로 향한다. `workspace:*` 표시는 각 패키지 manifest의 선언이며, Server가 Runner와 Repo Host를 가져오는 경로는 manifest 의존성이 아닌 상대 소스 import다. `packages/adapters`는 빈 export의 독립 슬롯이고, 실제 모델 어댑터 구현은 Server의 `models/`에 있다.

```mermaid
flowchart LR
  Web["apps/web"] -->|"workspace:*"| Protocol["packages/protocol"]
  Server["apps/server"] -->|"workspace:*"| Protocol
  Server -->|"workspace:*"| Policy["packages/policy"]
  Policy -->|"workspace:*"| Protocol
  Repo["packages/repo-host"] -->|"workspace:*"| Protocol
  Server -->|"상대 소스 import"| Repo
  Server -->|"상대 소스 import"| Runner["apps/runner"]
  Adapters["packages/adapters · 빈 export"]
```

| 노드 | 근거 코드 |
| --- | --- |
| Web | `apps/web/package.json`, `apps/web/src/` |
| Server | `apps/server/package.json`, `apps/server/src/workers/runner-workspace.ts`, `apps/server/src/repositories/configured-host.ts` |
| Protocol | `packages/protocol/package.json`, `packages/protocol/src/index.ts` |
| Policy | `packages/policy/package.json`, `packages/policy/src/index.ts` |
| Budget | `apps/server/src/workers/project-budget.ts`, `apps/server/src/workers/budget-hold.ts` |
| Journal | `apps/server/src/models/send-journal.ts`, `apps/server/src/db/resume-store.ts` |
| Recovery | `apps/server/src/api/read-recovery.ts`, `apps/server/src/db/read-recovery.ts` |
| Repo | `packages/repo-host/package.json`, `packages/repo-host/src/index.ts` |
| Runner | `apps/runner/package.json`, `apps/runner/src/client.ts` |
| Adapters | `packages/adapters/package.json`, `packages/adapters/src/index.ts`, 실제 모델 레지스트리는 `apps/server/src/models/adapters.ts` |

## 3. Server 모듈과 포트

`main.ts`가 API와 Engine을 연결하고, Engine이 Board·이벤트 로그·모델·도구·스케줄러 연결을 조립한다. Router는 로그에 연결해 작업을 스케줄링하고 에이전트와 Worker가 모델을 호출한다. 저장소와 작업공간 접근은 각각 RepoHost와 WorkerWorkspace 경계를 거치며, WorkerGateway는 API나 Worker 프로세스가 아니라 도구의 세션 실행 인터페이스다.

```mermaid
flowchart LR
  Main["main.ts · 시작과 조립"] --> Api["Hono API"]
  Main --> Engine["Engine"]
  Api --> Engine
  Engine --> Board["Board · 조회와 상태"]
  Engine --> Log["EventLog · 기록"]
  Engine --> Agents["Router / Scheduler / Move"]
  Engine --> Tools["ToolRunner / 핸들러"]
  Board --> Log
  Log --> Db["SQLite"]
  Log -->|"이벤트 훅"| Agents
  Agents --> Tools
  Agents --> Model["ModelConnector"]
  Tools -->|"WorkerGateway"| Workers["Worker 루프"]
  Workers --> Model
  Model -->|Worker 요청| Budget["프로젝트 예산 확인"]
  Workers --> Journal["읽기 Worker 전송 저널 · 설정 시"]
  Journal --> Db
  Api --> Recovery["읽기 복구 조회와 선택"]
  Recovery --> Db
  Budget --> Db
  Workers -->|"WorkerWorkspace"| Workspace["Runner 작업공간 어댑터"]
  Tools -->|"RepoHost"| Repo["저장소 호스트 어댑터"]
```

| 노드 | 근거 코드 |
| --- | --- |
| Main | `apps/server/src/main.ts` |
| Api | `apps/server/src/api/app.ts` |
| Engine | `apps/server/src/engine.ts` |
| Board | `apps/server/src/board.ts`, `apps/server/src/board/data.ts` |
| Log | `apps/server/src/events/log.ts` |
| Db | `apps/server/src/db/open.ts`, `apps/server/src/db/migrations.ts` |
| Agents | `apps/server/src/agents/scheduler.ts`, `apps/server/src/agents/move.ts` |
| Tools | `apps/server/src/tools/runner.ts`, `apps/server/src/tools/handlers.ts` |
| Model | `apps/server/src/models/connector.ts` |
| Workers | `apps/server/src/ports.ts`의 WorkerGateway, `apps/server/src/workers/loop.ts` |
| Workspace | `apps/server/src/workers/workspace.ts`, `apps/server/src/workers/runner-workspace.ts`, `apps/server/src/workers/runner-write-workspace.ts` |
| Repo | `packages/repo-host/src/types.ts`의 RepoHost, `apps/server/src/repositories/configured-host.ts` |

## 4. Coordinator → Orchestrator → Worker

Coordinator는 프로젝트에서 스레드를 열고, Orchestrator는 스레드 범위에서 이슈 작업을 Worker에게 요청한다. Worker는 이슈에 연결된 별도 세션에서 실행되며, 세션 활동과 결과가 기록되고 Orchestrator는 필요하면 Coordinator에게 스레드 결과를 전달한다. 이 구분은 논리적 역할 경계이지 세 개의 배포 서비스가 아니다.

```mermaid
flowchart LR
  Coordinator["Coordinator · 프로젝트 단위"]
  Orchestrator["Orchestrator · 스레드 단위"]
  Worker["Worker · 이슈별 세션"]
  Board["Board / EventLog"]
  Coordinator -->|"thread_open · ThreadOpenInput"| Orchestrator
  Orchestrator -->|"worker_call · WorkerCallInput → WorkerStart"| Worker
  Worker -->|"SessionRun · Activity · WorkerResult"| Board
  Board -->|"세션 이벤트로 스레드 깨우기"| Orchestrator
  Orchestrator -->|"보고 · MessageEnvelope / ThreadReport"| Coordinator
```

| 노드 | 근거 코드 |
| --- | --- |
| Coordinator | `apps/server/src/agents/move.ts`, `apps/server/src/tools/handlers.ts`, `packages/protocol/src/tools.ts`의 ThreadOpenInput |
| Orchestrator | `apps/server/src/agents/scheduler.ts`, `apps/server/src/tools/worker-dispatch.ts`, `packages/protocol/src/tools.ts`의 WorkerCallInput, `packages/protocol/src/messages.ts`의 MessageEnvelope와 ThreadReport |
| Worker | `apps/server/src/ports.ts`의 WorkerStart, `apps/server/src/workers/loop.ts`, `packages/protocol/src/session.ts`, `packages/protocol/src/worker-result.ts` |
| Board | `apps/server/src/board.ts`, `apps/server/src/events/log.ts`, `apps/server/src/agents/scheduler.ts` |

## 5. 작업 한 건의 흐름

프로젝트 채팅에서 받은 작업을 Coordinator가 스레드로 연결한다. Worker 종료는 이슈 완료가 아니다. Worker의 모델 전송은 프로젝트 예산 확인을 거치며, 발행과 승인은 별도 경로다.

```mermaid
sequenceDiagram
    actor A as 사람
    participant B as 게시판 API와 Board
    participant C as Coordinator
    participant O as Orchestrator
    participant W as Worker 루프
    participant H as 저장소 호스트
    A->>B: 프로젝트 채팅
    B-->>C: 프로젝트 턴 예약
    C->>B: thread_open 또는 thread_note
    B-->>O: 스레드 턴 예약
    O->>B: checklist_update 및 issue_save
    O->>B: worker_call
    B->>W: 세션 실행
    W->>W: 모델 호출 경계에서 프로젝트 예산 확인
    W-->>B: 활동 및 결과
    B-->>O: 조건을 충족한 세션 알림
    opt 호스트에서 대상 브랜치 확인 가능
        O->>H: repo_branch_verify 및 pr_open
        O->>B: pr_link_issue와 decision_request
        A->>B: 결정 답변
        O->>H: decision_execute에서 승인과 고정 head 확인 후 병합 요청
    end
    O->>B: report
    B-->>C: 프로젝트 보고 턴 예약
    C->>B: chat_reply
    B-->>A: 채팅 응답
```

| 노드 | 코드 위치 |
| --- | --- |
| A, B | `apps/server/src/api/app.ts`, `apps/server/src/board.ts`, `apps/web/src/components/ProjectChat.tsx` |
| C, O | `apps/server/src/agents/move.ts`, `apps/server/src/agents/scheduler.ts`, `apps/server/src/tools/handlers.ts` |
| W | `apps/server/src/tools/worker-dispatch.ts`, `apps/server/src/workers/loop.ts` |
| H | `apps/server/src/tools/handlers.ts` 저장소 도구와 결정 실행, `apps/server/src/repositories/configured-host.ts` |

## 6. 이슈 댓글에서 @호출한 Worker의 흐름

유효한 댓글 멘션은 Worker 호출 계획과 예약을 만든다. 기존 세션 지시와 새 작업 공간 준비는 별개이며, 질문을 남겨도 세션은 끝나지 않는다.

```mermaid
sequenceDiagram
    participant A as 게시판 API
    participant B as Board와 멘션 처리
    participant D as Dispatch
    participant W as Worker 루프
    participant R as Runner
    participant E as EventLog와 WakeStore
    participant O as Orchestrator
    A->>B: 댓글 저장 및 멘션 대상 확인
    B->>D: Worker 호출 계획과 예약
    alt 같은 역할의 열린 세션
        D->>W: 기존 세션에 지시 전달
    else 준비된 새 예약
        D->>W: 새 세션 시작
        W->>R: 구성된 작업 공간 준비
    end
    loop 허용된 작업 공간 도구
        W->>R: 확인한 범위의 도구 호출
        R-->>W: 도구 결과
    end
    W->>E: 질문 또는 종료 결과 이벤트
    opt 연결 스레드 및 라우팅 조건 충족
        E-->>O: 실행 예약
    end
```

| 노드 | 코드 위치 |
| --- | --- |
| A | `apps/server/src/api/board.ts` 이슈 댓글 POST |
| B, D | `apps/server/src/board/mentions.ts`, `apps/server/src/tools/board-post.ts`, `apps/server/src/tools/board-dispatch.ts`, `apps/server/src/tools/worker-dispatch.ts` |
| W, R | `apps/server/src/workers/loop.ts`, `apps/server/src/workers/tools.ts`, `apps/runner/src/server.ts` |
| E, O | `apps/server/src/events/log.ts`, `apps/server/src/agents/scheduler.ts`, `apps/server/src/agents/wakes.ts` |

## 7. 공통 모델 호출 경로

Coordinator와 Orchestrator의 턴 할당, Worker 역할별 선택은 한 모델 커넥터로 모입니다. 노력 수준(effort)은 지원하는 모델의 비-Coordinator 요청에만 전달됩니다. 성공한 모델 단계의 사용량과 등록 단가가 있을 때 계산한 비용, 실패 시 분류·가림 처리한 오류가 호출자에게 기록됩니다.

```mermaid
flowchart TD
    A["Coordinator / Orchestrator 턴"] --> B["턴 모델 할당"]
    C["Worker 호출"] --> D["역할별 선택 → 세션 모델·effort"]
    B --> E["ModelConnector.run"]
    D --> E
    F["카탈로그 구성: 어댑터 설정 → SDK 모델"] -->|등록| E
    E -->|Worker 요청| K["프로젝트 예산 확인"]
    E -->|Coordinator 또는 Orchestrator| G
    K -->|전송 허용| G["선택 모델 생성 호출"]
    E -->|읽기 Worker 저널 사용 시| L["전송 저널"]
    G -->|기록 대상 시도| L
    G --> H["설정된 제공자"]
    G -->|성공 단계| I["토큰 사용량·비용 기록"]
    E -->|호출·설정 오류| J["오류 분류·가림 후 기록"]
```

| 노드 | 코드 위치 |
| --- | --- |
| A Coordinator / Orchestrator 턴 | `apps/server/src/agents/move.ts` `runMove` |
| B 턴 모델 할당 | `apps/server/src/models/assignments.ts` `forTurn` |
| C Worker 호출 | `apps/server/src/tools/worker-dispatch.ts` `prepareWorkerCall` |
| D 역할별 선택·세션 모델 | `apps/server/src/models/assignments.ts` `roleChoices`, `apps/server/src/workers/loop.ts` `#generate` |
| E 공통 커넥터 | `apps/server/src/models/connector.ts` `ModelConnector.run` |
| K 예산 확인 | `apps/server/src/models/connector.ts`, `apps/server/src/workers/project-budget.ts` |
| L 전송 저널 | `apps/server/src/models/send-journal.ts`, `apps/server/src/db/resume-store.ts` |
| F 어댑터 등록 | `apps/server/src/models/providers.ts` `modelCatalog`, `apps/server/src/models/adapters.ts` `ADAPTERS` |
| G 생성 호출 | `apps/server/src/models/connector.ts` `ModelConnector.run`의 `generateText` 호출 |
| H 제공자 | `apps/server/src/models/providers.ts`의 공급자 어댑터 구성, `apps/server/src/models/paygo-model.ts` |
| I 사용량·비용 | `apps/server/src/models/connector.ts` `onStepFinish`, `costUsd` |
| J 오류 | `apps/server/src/models/connector.ts` `describeError`, `ModelConnector.run` |

## 8. 스레드·세션·이슈 상태

### 8a. 작업 스레드 상태

스레드를 열면 `working`으로 시작합니다. 결과 보고는 열린 결정 카드가 없는 경우 `review_ready`로 보내고, 이외의 보고 결과는 `blocked`로 보냅니다. 완료·숨김·재개에는 별도 수명 주기 규칙이 적용됩니다. 화면의 `hidden`은 저장 시 `done`과 별도 표시 플래그로 표현하며, `failed`와 `stopped`는 프로토콜 열거값이지만 아래 대표 흐름의 전이로 그리지 않았습니다.

```mermaid
stateDiagram-v2
    state "working" as A
    state "review_ready" as B
    state "blocked" as C
    state "done" as D
    state "hidden" as E
    [*] --> A
    A --> B: 결과 보고, 열린 카드 없음
    A --> C: 그 외 보고
    B --> A: 사용자 메시지, 열린 카드 없음
    C --> A: 사용자 메시지, 열린 카드 없음
    A --> D: 완료 검사 통과
    B --> D: 완료 검사 통과
    C --> D: 완료 검사 통과
    D --> E: 숨김
    D --> A: 재개
    E --> A: 재개
```

| 노드 | 코드 위치 |
| --- | --- |
| A `working` | `apps/server/src/board.ts` `createThread`, `apps/server/src/engine.ts` `postThreadMessage` |
| B `review_ready` | `apps/server/src/tools/handlers.ts` `report` |
| C `blocked` | `apps/server/src/tools/handlers.ts` `report` |
| D `done` | `apps/server/src/board.ts` `changeThreadLifecycle`, `#threadBlockers` |
| E `hidden` | `apps/server/src/board.ts` `changeThreadLifecycle`, `#writeThreadStatus` |

### 8b. Worker 세션 상태

아래 이름은 프로토콜에 정의된 세션 상태입니다. 해당 세션이 질문 중이면 지시를 받아 다시 활동할 수 있고, 실행이 끝나면 정상·오류·취소로 기록됩니다. `stale`은 일반 실행 결과가 아니라 일정 시간 활동이 없을 때 조회 화면에 나타나는 상태로, 저장된 세션을 종료하거나 작업 잠금을 풀지는 않습니다.

```mermaid
stateDiagram-v2
    state "pending" as A
    state "active" as B
    state "awaitingInput" as C
    state "complete" as D
    state "error" as E
    state "canceled" as F
    [*] --> A
    A --> B: 활동 기록
    B --> C: 질문
    C --> B: 추가 지시
    B --> D: 정상 결과
    B --> E: 실행·정리 오류
    B --> F: 취소
    note right of B: 오래된 활동은 조회에서만 stale
```

| 노드 | 코드 위치 |
| --- | --- |
| A `pending` | `apps/server/src/board.ts` `createSession` |
| B `active` | `apps/server/src/workers/loop.ts` `#run`, `#emit` |
| C `awaitingInput` | `apps/server/src/workers/loop.ts` `#run`의 `needs_input` 분기 |
| D `complete` | `apps/server/src/workers/loop.ts` `#persistTerminal`, `#emit` |
| E `error` | `apps/server/src/workers/loop.ts` `#persistTerminal` |
| F `canceled` | `apps/server/src/workers/loop.ts` `#persistTerminal`, `apps/server/src/tools/handlers.ts` `worker_cancel` |
| B의 조회 주석 `stale` | `apps/server/src/board.ts` `sessionView` |

### 8c. 이슈 상태

이슈는 팀별 상태를 사용하며, 아래는 기본 이름과 자동 전이입니다. 시작이 관측되면 대기·미착수 이슈는 진행 중으로 바뀔 수 있고, 연결 PR은 상태 기준이 여전히 일치할 때만 검토·완료 상태로 바꿀 수 있습니다. Worker 세션의 `complete` 자체가 이슈를 `Done`으로 바꾸지는 않습니다.

```mermaid
stateDiagram-v2
    state "Backlog / Todo" as A
    state "In Progress" as B
    state "In Review" as C
    state "Done" as D
    state "팀에서 지정한 상태" as E
    A --> B: Worker 시작 관측
    B --> C: 연결 PR이 열림
    C --> D: closes 관계인 PR 병합
    A --> E: 수동 상태 변경
    B --> E: 수동 상태 변경
    C --> E: 수동 상태 변경
```

| 노드 | 코드 위치 |
| --- | --- |
| A Backlog / Todo | `apps/server/src/board/data.ts` `DEFAULT_STATUSES`, `apps/server/src/board.ts` `createIssue` |
| B In Progress | `apps/server/src/board.ts` `advanceIssueForSession`, `statusOfType` |
| C In Review | `apps/server/src/repositories/tools.ts` 연결 PR 기반 이슈 상태 갱신 |
| D Done | `apps/server/src/repositories/tools.ts` 연결 PR의 `merged` + `closes` 상태 갱신 |
| E 팀 지정 상태 | `apps/server/src/api/board.ts` 이슈 상태 PATCH, `apps/server/src/board/data.ts` `DEFAULT_STATUSES` (`Canceled`·`Duplicate` 포함) |

## 9. 실제 SQLite ER

코드의 마이그레이션 v29까지를 기준으로 한다. 각 그림은 주요 열과 외래 키를 표시한다.

### 9a. 보드·스레드·모델 설정

이 그림의 선은 마이그레이션에 실제로 선언된 외래 키(FK)만 나타낸다. 팀을 거치지 않고 프로젝트를 가리키는 열이 따로 있으며, 이슈의 상태 FK는 `(project_id, status_id)` 두 열을 함께 참조한다.

```mermaid
erDiagram
    actor ||..o{ project : "owner_id, coordinator_id"
    project ||..o{ team : project_id
    project ||--o{ status : project_id
    team |o..o{ status : team_id
    team ||..o{ label : team_id
    project ||..o{ thread : project_id
    actor ||..o{ thread : orchestrator_id
    project ||..o{ issue : project_id
    team |o..o{ issue : team_id
    status ||..o{ issue : "project_id, status_id"
    actor ||..o{ issue : created_by
    actor |o..o{ issue : "assignee_id, delegate_id, branch_worker_id"
    issue |o..o{ issue : parent_id
    thread |o..o{ issue : thread_id
    issue ||--o{ issue_label : issue_id
    label ||--o{ issue_label : label_id
    issue ||--o{ issue_relation : "issue_id, related_id"
    issue ||..o{ comment : issue_id
    comment |o..o{ comment : parent_id
    actor ||..o{ comment : author_id
    issue ||..o{ agent_session : issue_id
    actor ||..o{ agent_session : worker_id
    comment |o..o{ agent_session : directive_comment_id
    issue ||..o{ mention : issue_id
    comment |o..o{ mention : comment_id
    actor ||..o{ mention : actor_id
    agent_session |o..o{ mention : session_id
    agent_session ||..o{ agent_activity : session_id
    actor ||..o{ agent_activity : author_id
    issue ||..o{ link : issue_id
    thread ||..o{ decision : thread_id
    issue |o..o{ decision : issue_id
    actor |o..o{ decision : answered_by
    project ||..o{ document : project_id
    actor ||..o{ document : created_by
    project ||..o{ memory : project_id
    actor ||..o{ memory : updated_by
    project ||..o{ model_assignment : project_id
    actor ||..o{ model_assignment : changed_by
    project ||..o{ model_group : project_id
    project ||..o{ provider_account : project_id
    project {
        TEXT id PK
        TEXT key UK
        TEXT owner_id FK
        TEXT coordinator_id FK
    }
    thread {
        TEXT id PK
        TEXT project_id FK
        TEXT orchestrator_id FK
        TEXT status
        TEXT open_event_id
    }
    status {
        TEXT project_id PK, FK
        TEXT id PK
        TEXT team_id FK
        TEXT type
    }
    issue {
        TEXT id PK
        TEXT project_id FK
        INTEGER number
        TEXT status_id FK
        TEXT team_id FK
        TEXT thread_id FK
        TEXT branch UK
    }
    agent_session {
        TEXT id PK
        TEXT issue_id FK
        TEXT worker_id FK
        TEXT state
        INTEGER writes
    }
    decision {
        TEXT id PK
        TEXT thread_id FK
        TEXT issue_id FK
        TEXT status
        TEXT answered_by FK
    }
    model_assignment {
        TEXT id PK
        TEXT project_id FK
        TEXT target
        TEXT model
        TEXT effort
    }
```

| 노드 | 코드 |
| --- | --- |
| project, actor, status, thread, issue, comment, agent_session, decision | `apps/server/src/db/migrations.ts`의 최초 DDL |
| model_assignment, model_group, provider_account | 같은 파일의 모델 설정 DDL |
| team, label, issue_label, issue_relation, mention, agent_activity, link, document, memory | 같은 파일의 보드 DDL과 `ALTER TABLE issue/status … team_id` |

### 9b. 실행·영속화·감사

운영 보조 테이블도 같은 SQLite 스키마에 있다. `event.project_id/thread_id/actor_id/caused_by`, `board_dispatch.post_id/role_id`, `idempotency.actor_id`는 이름이나 조회 규칙으로 연관될 수 있지만 FK가 아니므로 선을 그리지 않았다.

```mermaid
erDiagram
    project |o..o{ external_effect : project_id
    issue ||--o{ issue_pull : issue_id
    issue ||..o{ issue_unpushed : issue_id
    agent_session ||--o| worker_finish : session_id
    event ||..o{ board_dispatch : post_event_id
    agent_session ||..o{ board_dispatch : session_id
    mention |o..o{ board_dispatch : mention_id
    actor ||--o{ agent_wake : agent_id
    event ||--o{ agent_wake : trigger_id
    project ||--o| agent_wake_chain : project_id
    idempotency {
        TEXT actor_id PK
        TEXT tool PK
        TEXT key PK
    }
    audit_installation {
        INTEGER singleton PK
    }
    model_turn_input {
        TEXT sha PK
    }
    event {
        INTEGER seq PK
        TEXT id UK
        TEXT type
        TEXT actor_id
        TEXT caused_by
    }
    agent_wake {
        TEXT agent_id PK, FK
        TEXT trigger_id PK, FK
        TEXT state
        INTEGER attempts
    }
    board_dispatch {
        TEXT id PK
        TEXT post_event_id FK
        TEXT session_id FK
        TEXT source
        TEXT phase
    }
    worker_finish {
        TEXT session_id PK, FK
        TEXT outcome
        INTEGER retain_only
    }
    issue_pull {
        TEXT issue_id PK, FK
        TEXT repo PK
        INTEGER pr PK
        TEXT relation
        TEXT head_sha
    }
```

| 노드 | 코드 |
| --- | --- |
| project, issue, actor, agent_session, event, idempotency | `apps/server/src/db/migrations.ts` 최초 DDL |
| external_effect, issue_pull, issue_unpushed, worker_finish | 같은 파일의 작업 결과 DDL 및 `external_effect.project_id` 변경 |
| mention, board_dispatch | 같은 파일의 보드 DDL 및 발송 예약 DDL |
| audit_installation, model_turn_input, agent_wake, agent_wake_chain | 같은 파일의 감사·실행 입력·깨우기 DDL |

### 9c. 모델 재시작 저널

복합 키는 같은 필드 묶음으로 연결한다. 외래 키 테이블은 관계를 읽는 데 필요한 것만 함께 표시한다.

```mermaid
erDiagram
    project ||..o{ resume_generation : project_id
    resume_generation {
        text project_id PK, FK
        text session_id PK
        integer generation PK
    }
    resume_generation ||..o{ resume_checkpoint : "project_id, session_id, generation"
    event ||..o{ resume_checkpoint : event_seq
    resume_checkpoint {
        text project_id PK, FK
        text session_id PK, FK
        integer generation PK, FK
        integer version PK
        integer event_seq FK
    }
    project ||..o{ resume_request_snapshot : project_id
    resume_request_snapshot {
        text project_id PK, FK
        text snapshot_id PK
    }
    resume_request_snapshot ||..o{ resume_snapshot_ref : "project_id, snapshot_id"
    event ||..o{ resume_snapshot_ref : event_seq
    resume_snapshot_ref {
        text project_id PK, FK
        text snapshot_id PK, FK
        integer ordinal PK
        integer event_seq FK
    }
    resume_generation ||..o{ resume_model_request : "project_id, session_id, generation"
    resume_request_snapshot ||..o| resume_model_request : "project_id, snapshot_id"
    resume_model_request {
        text project_id PK, FK
        text session_id PK, FK
        integer generation PK, FK
        text request_key PK
        text snapshot_id FK
    }
    resume_model_request ||..o{ resume_model_attempt : "project_id, session_id, generation, request_key"
    resume_model_attempt {
        text project_id PK, FK
        text session_id PK, FK
        integer generation PK, FK
        text request_key PK, FK
        integer attempt PK
        text outcome
    }
    resume_model_attempt ||..o| resume_attempt_usage : "project_id, session_id, generation, request_key, attempt"
    event ||..o| resume_attempt_usage : event_seq
    resume_attempt_usage {
        text project_id PK, FK
        text session_id PK, FK
        integer generation PK, FK
        text request_key PK, FK
        integer attempt PK, FK
        integer event_seq FK
    }
```

| 노드 | 코드 위치 |
| --- | --- |
| `resume_generation` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `resume_checkpoint` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `resume_request_snapshot` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `resume_snapshot_ref` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `resume_model_request` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `resume_model_attempt` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `resume_attempt_usage` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `event` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `project` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |

### 9d. 읽기 Worker 소유와 복구

재진입 준비에 쓰는 단계 수와 실행 시간은 저장된 남은 값과 현재 역할 상한 중 더 작은 값이다. 입증된 활성 시간만 차감하고 단일 모델 재전송(B1)의 활성 시간은 한 번만 반영한다. 시간을 입증하지 못하거나 한도가 소진되면 보류한다. 이는 준비 판정이며 Worker 자동 실행이 아니다.

복합 키는 같은 필드 묶음으로 연결한다. 외래 키 테이블은 관계를 읽는 데 필요한 것만 함께 표시한다.

```mermaid
erDiagram
    project ||..o{ read_worker_owner : project_id
    agent_session ||..o| read_worker_owner : session_id
    read_worker_owner {
        text project_id PK, FK
        text role_id PK
        text session_id PK, FK
        text phase
    }
    read_worker_owner ||..o{ read_worker_receipt : "project_id, role_id, session_id"
    read_worker_receipt {
        text project_id PK, FK
        text role_id PK, FK
        text session_id PK, FK
        integer generation PK
        text request_key PK
        integer attempt PK
        integer slot PK
        text outcome
    }
    project ||..o{ read_recovery_batch : project_id
    read_recovery_batch {
        text project_id PK, FK
        text boot_id PK
    }
    read_recovery_batch ||..o{ read_recovery_ticket : "project_id, boot_id"
    read_worker_owner ||..o{ read_recovery_ticket : "project_id, role_id, session_id"
    actor |o..o{ read_recovery_ticket : chosen_by
    read_recovery_ticket {
        text project_id PK, FK
        text boot_id FK
        text role_id FK
        text session_id PK, FK
        integer generation PK
        integer checkpoint PK
        text choice
        text chosen_by FK
    }
    read_worker_owner ||..o{ resume_model_boundary : "project_id, role_id, session_id"
    resume_model_attempt ||..o| resume_model_boundary : "project_id, session_id, generation, request_key, attempt"
    resume_model_boundary {
        text project_id PK, FK
        text role_id FK
        text session_id PK, FK
        integer generation PK, FK
        text request_key PK, FK
        integer attempt PK, FK
    }
    read_recovery_ticket ||..o| read_recovery_send : "project_id, session_id, generation, checkpoint"
    resume_model_boundary ||..o{ read_recovery_send : "project_id, session_id, origin_generation, request_key, origin_attempt"
    read_recovery_send {
        text project_id PK, FK
        text session_id PK, FK
        integer generation PK, FK
        integer checkpoint PK, FK
        integer origin_generation FK
        text request_key FK
        integer origin_attempt FK
        text outcome
    }
```

| 노드 | 코드 위치 |
| --- | --- |
| `read_worker_owner` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `read_worker_receipt` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `read_recovery_batch` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `read_recovery_ticket` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `resume_model_boundary` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `read_recovery_send` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `actor` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `agent_session` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `project` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `resume_model_attempt` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |

### 9e. 프로젝트 예산 중단

Runner 복원은 `stopAll`, 준비 제거, 번들 복원 각각의 직전에 프로젝트 예산 중단을 다시 확인한다. 부팅 시 미전송이 확인된 예약은 상태 조회 전에 재검사 대상으로 잡아, 조회와 재검사가 끝나기 전 다른 경로가 전송하지 않게 한다.

복합 키는 같은 필드 묶음으로 연결한다. 외래 키 테이블은 관계를 읽는 데 필요한 것만 함께 표시한다.

```mermaid
erDiagram
    project ||..o| project_budget_stop : project_id
    event ||..o{ project_budget_stop : cause_seq
    project_budget_stop {
        text project_id PK, FK
        integer cause_seq FK
        text mode
        text settings
    }
    project_budget_stop ||..o| project_budget_stop_phase : project_id
    project_budget_stop_phase {
        text project_id PK, FK
        text phase
        text reason
    }
    project_budget_stop_phase ||..o{ project_budget_session_hold : project_id
    agent_session ||..o{ project_budget_session_hold : session_id
    project_budget_session_hold {
        text project_id PK, FK
        text session_id PK, FK
        text state
    }
```

| 노드 | 코드 위치 |
| --- | --- |
| `project_budget_stop` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `project_budget_stop_phase` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `project_budget_session_hold` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `agent_session` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `event` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |
| `project` | `apps/server/src/db/migrations.ts`의 같은 이름 DDL |

## 10. 신뢰 표식과 인용 경계

`principal`, `cited`, `relay`, `external`은 프로토콜이 허용하는 신뢰 표식이다. 인용은 같은 프로젝트의 `principal` 원문에서 서버가 복사하며, 이를 담은 새 메시지 본문의 신뢰 등급을 자동 승격하지 않는다. Worker 결과 조회는 허용된 세션의 내용만 골라 `external`로 반환한다.

```mermaid
flowchart LR
    P["인증된 직접 입력: principal"] --> E["메시지 및 이벤트 기록"]
    R["결정 전달: relay"] --> E
    E --> C["인용 검사: 프로젝트·작성자·종류·principal"]
    C -->|검사 통과| Q["저장된 원문 그대로 Cite 구성"]
    Q --> M["새 봉투의 cites"]
    M --> E
    T["프로토콜 Trust enum: principal / cited / relay / external"] --> E
    W["Worker 결과 조회"] --> X["허용된 결과만 반환: external"]
```

| 노드 | 코드 |
| --- | --- |
| P | `apps/server/src/api/app.ts`의 `trust: "principal"`과 `apps/server/src/api/board.ts` |
| R | `apps/server/src/agents/decision-outbox.ts` |
| E, C, Q, M | `apps/server/src/messages.ts`의 `Messages.post`, `Messages.cite` |
| T | `packages/protocol/src/common.ts`의 `Trust` |
| W, X | `apps/server/src/tools/project.ts`의 Worker 결과 필터 |

### 10b. 인증·네트워크와 자식 프로세스

Server는 사용자 인증과 모델·저장소 연결을 담당하고 Runner는 작업공간 요청을 인증한다. 기본 Compose는 함께 배포하는 Runner 연결을 설정한다. 내부 링크의 API 인증과 자식 환경 축소는 서로 다른 경계이며, 자식이 컨테이너 안의 모든 다른 경로·프로세스에서 격리된다는 뜻은 아니다.

```mermaid
flowchart LR
    B["브라우저 · 사용자 인증"] -->|"루프백 공개 REST / SSE"| S["Server · 사용자·모델·호스트 연결"]
    S -->|"공급자용 키"| M["설정한 모델 공급자"]
    S -->|"저장소용 키"| G["설정한 GitHub 호스트"]
    S -->|"내부 runner-link · 요청 인증"| R["Runner · 전체 / 읽기 토큰 검증"]
    R -->|"허용 경로와 작업 공간 검사"| W["이슈 작업 공간"]
    W -->|"검증한 프로그램 및 새 환경 목록"| P["자식 프로세스 · PATH, HOME 등"]
```

| 노드 | 코드 위치 |
| --- | --- |
| B, S | `deploy/docker-compose.yml`의 서버 바인딩과 환경, `apps/server/src/main.ts`의 API 인증 |
| M, G | `apps/server/src/models/providers.ts`, `apps/server/src/repositories/configured-host.ts` |
| R | `deploy/docker-compose.yml`의 runner 환경과 내부 네트워크, `apps/runner/src/server.ts`의 토큰·도구 구분 |
| W, P | `apps/runner/src/workspaces.ts`, `apps/runner/src/commands.ts`의 실행 디렉터리 및 자식 환경 |

## 11. Runner 실행 경계

Runner HTTP 처리기는 인증과 경로·메서드를 확인하고, 읽기 토큰에는 정해진 도구만 허용한다. 작업공간과 번들 요청에는 각 경로의 추가 조건이 있으며, 번들 처리를 위한 프로세스 범위를 확인할 수 없으면 해당 요청을 거절한다. 헬스 조회 성공만으로 쓰기 가능이나 배포 검증을 뜻하지 않는다.

```mermaid
flowchart TD
    C["RunnerClient"] --> H["Runner HTTP 처리기"]
    H -->|GET health| V["기능 및 프로세스 저널 상태"]
    H --> A["Bearer 검증 및 허용 경로·메서드 검사"]
    A -->|읽기 토큰| R["허용된 읽기 도구만"]
    A -->|전체 토큰 및 경로별 조건| F["도구·작업공간·번들 처리"]
    R --> T["도구 처리기와 작업공간 검증"]
    F --> T
    F --> W["Workspaces: git worktree 준비·상태·제거"]
    F --> B["번들 및 체크포인트 경로"]
    B --> P["프로세스 추적 및 저장소 안전 확인"]
```

| 노드 | 코드 |
| --- | --- |
| C | `apps/runner/src/client.ts`의 `RunnerClient` |
| H, V, A, R, F, T | `apps/runner/src/server.ts`의 `createRunnerHandler`, `readTools`, `callTool` |
| W | `apps/runner/src/workspaces.ts` 및 `apps/runner/src/server.ts`의 작업공간 경로 |
| B | `apps/runner/src/bundles.ts`, `apps/runner/src/bundle-storage.ts`, `apps/runner/src/server.ts` |
| P | `apps/runner/src/tracked-processes.ts` 및 `apps/runner/src/server.ts`의 `requireBundleProcessCoverage` |

## 12. 웹 진입·화면·갱신

웹은 연결 상태를 복원하거나 연결 폼을 표시하고, 연결 후 설정 확인을 거쳐 작업공간을 연다. REST로 데이터를 읽고 프로젝트 SSE를 구독하며, 이벤트 종류에 따라 화면별 갱신 신호 또는 채팅·사용량 상태를 반영한다. 기본 탭 저장은 `sessionStorage`를 쓰고 메모리 전용 모드는 저장된 연결 정보를 지운다.

```mermaid
flowchart TD
    A["App"] --> S["탭 저장 또는 메모리 전용"]
    A -->|미연결| F["ConnectForm"]
    A -->|연결됨| G["SetupGate"]
    G --> W["Workspace"]
    W --> REST["REST API 클라이언트"]
    W --> SSE["프로젝트 SSE 구독"]
    REST --> L["스레드 목록"]
    SSE --> E["검증·재연결·중복 제거"]
    E --> N["이벤트에 따른 상태 갱신"]
    N --> L
    N --> B["BoardView"]
    B --> RR["ReadRecoveryInbox"]
    RR --> REST
    N --> M["MemoryView"]
    N --> C["ProjectChat"]
    N --> T["ThreadPanel / ThreadView"]
    N --> P["ModelsPanel 및 사용량 상태"]
    W --> D["DocumentsView"]
```

| 노드 | 코드 |
| --- | --- |
| A, W, L, N, T | `apps/web/src/App.tsx`의 `App`, `Workspace`, `ThreadPanel` 및 이벤트 콜백 |
| S | `apps/web/src/api/connection-storage.ts` |
| F, G | `apps/web/src/components/ConnectForm.tsx`, `apps/web/src/components/Setup.tsx` |
| REST | `apps/web/src/api/client.ts` |
| SSE, E | `apps/web/src/api/events.ts`의 `openEventStream`, `apps/web/src/api/sse.ts` |
| B, M, C, D | `apps/web/src/components/`의 `BoardView.tsx`, `MemoryView.tsx`, `ProjectChat.tsx`, `DocumentsView.tsx` |
| RR | `apps/web/src/components/ReadRecoveryInbox.tsx`, `apps/web/src/api/board.ts` |
| P | `apps/web/src/components/models/` 및 `apps/web/src/App.tsx`의 `countTurn` |

| 화면 | 사용하는 API 예 |
| --- | --- |
| 연결·작업 공간 | `GET /api/health`, `GET /api/projects/:projectId/threads`, `GET /api/projects/:projectId/events` |
| 프로젝트 채팅·스레드 | `POST /api/projects/:projectId/chat`, `GET /api/threads/:threadId`, `POST /api/threads/:threadId/messages` |
| Board·상세·알림 | `GET /api/projects/:projectId/issues`, 이슈의 `/comments`·`/sessions`·`/links`, `GET /api/projects/:projectId/inbox` |
| 읽기 복구 | 프로젝트의 `GET /read-recovery`, `POST /read-recovery/choice` |
| 모델 및 사용량 | 프로젝트의 `/models`·`/model-assignments`·`/model-groups`·`/provider-accounts`·`/usage` |
| 문서와 기억 | 프로젝트의 `/documents`·`/memory` |

### 설계에서 제안한 범위

아래 연결은 현재 동작이 아니다. 각 설계는 기존 실행 경로와 분리해 읽는다.

```mermaid
flowchart LR
    A["Worker 루프"] -.-> P["한도 전 비동기 검토 (미구현)"]
    A -.-> W["외부 Worker 실행 (미구현)"]
    B["프로젝트 화면"] -.-> M["프로젝트 멤버 권한 (미구현)"]
    B -.-> D["일상모드 전용 흐름 (미구현)"]
```

| 노드 | 코드 위치 또는 설계 |
| --- | --- |
| A | `apps/server/src/workers/loop.ts` |
| B | `apps/web/src/App.tsx` |
| P | [진행 검토 §4](13-worker-progress-review.md#4-한도의-90에서-비동기-검토) (미구현) |
| W | [외부 Worker §6](14-external-agent-workers.md#6-구현-분리) (미구현) |
| M | [프로젝트 멤버 권한표](15-project-members.md#permission-matrix) (미구현) |
| D | [일상모드 §6](16-direction-modes.md#6-일상모드에-새로-필요한-것) (미구현) |
