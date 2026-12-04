# 참고 시스템 조사

조사일은 2026-12-04이다. 각 절은 요약, 가져올 점, 바꾸거나 버릴 점 순서로 쓴다. 출처는 문서 끝에 모았다.

## 1. Linear 에이전트 모델

### 요약

- 에이전트는 워크스페이스의 앱 사용자다. 사람처럼 @호출되고, 이슈를 위임(delegate)받는다. 이슈를 에이전트에게 맡기면 담당자(assignee)가 아니라 위임 대상(delegate)이 정해져서, 책임은 사람에게 남는다.
- 이슈에 그 에이전트의 세션이 없을 때 @호출이나 위임이 생기면 `AgentSession`이 자동으로 만들어지고, 에이전트에게 `created` 웹훅이 간다. 세션이 이미 있는 외부 에이전트를 댓글로 다시 @호출하면 새 세션을 만들지 않고 가장 최근 세션에 후속으로 들어간다(2026-09-24 변경). 사람이 세션에 말을 더하면 `prompted` 웹훅이 간다. 웹훅 수신 쪽은 5초 안에 응답해야 한다.
- `created`를 받고 10초 안에 첫 활동을 보내지 않으면 세션이 응답 없음으로 보인다. 그 뒤로는 30분 동안 활동이 없으면 `stale`이 되고, 새 활동을 보내면 회복된다.
- 세션 상태는 `pending`, `active`, `awaitingInput`, `error`, `complete`, `stale` 여섯 가지다. 에이전트가 상태를 직접 바꾸지 않고, 마지막 활동에 따라 Linear가 정한다.
- 에이전트가 보내는 활동은 다섯 종류다. `thought`(생각), `action`(도구 실행, 결과는 선택), `elicitation`(사람에게 질문), `response`(끝난 결과), `error`(실패). 사람이 보낸 말은 `prompt` 활동이고, 에이전트는 만들 수 없다. `thought`와 `action`은 다음 활동이 오면 사라지는 임시(ephemeral) 활동으로 보낼 수 있다.
- 세션에는 단계 목록(`plan`, 단계 상태는 `pending`, `inProgress`, `completed`, `canceled`)과 외부 링크(`externalUrls`, PR 주소 포함)를 붙일 수 있다. 단계 목록은 늘 통째로 바꾼다.
- 에이전트에게 주는 문맥(`promptContext`)은 이슈 정보, 에이전트를 부른 댓글 스레드(primary directive), 다른 댓글 스레드, 팀 지침(guidance)을 태그로 나눈 글이다.
- 권장 동작: 위임받은 이슈가 아직 시작 전 상태면 일을 시작할 때 첫 "started" 상태로 옮긴다. 댓글은 나중에 고쳐질 수 있으므로, 대화를 다시 만들 때는 고정된 기록인 활동 목록을 읽는다.

### 가져올 점

- 세션·활동 모델을 거의 그대로 쓴다. 활동 다섯 종류와 `prompt`, 마지막 활동으로 정해지는 세션 상태, 10초 첫 응답과 30분 `stale` 감시를 따른다.
- 담당자(사람)와 위임 대상(에이전트)을 나눈다. 책임은 사람에게, 작업은 에이전트에게 둔다.
- 문맥을 "지시"(부른 댓글)와 "참고"(이슈 본문, 다른 댓글, 지침)로 나눠 준다. 에이전트는 지시만 따르고 나머지는 자료로 읽는다.
- 대화 복원은 고칠 수 없는 활동 기록에서 한다.

### 바꿀 점

- Linear에서는 같은 이슈에서 외부 에이전트를 댓글로 다시 @호출하면, 그 에이전트의 가장 최근 세션(진행 중이든 끝났든)에 후속 `prompt`로 들어간다(2026-09-24 변경). 다른 에이전트는 같은 이슈에서 따로 세션을 연다. COW-harness도 같은 역할을 다시 부르면 열린 세션의 `prompt`로 넣는다. 다른 점은, 브랜치에 쓰는 세션이 열려 있는 동안 브랜치에 쓰는 새 세션을 열 수 없게 한다는 것이다. 한 브랜치에 둘이 함께 쓰지 않게 하려는 것이다(02의 R9). 브랜치에 쓰지 않는 역할(explore, search, demo tester)은 Linear처럼 따로 세션을 연다.
- 취소 상태(`canceled`)를 더한다. 사람이나 Orchestrator가 멈춘 세션을 실패(`error`)와 구분하기 위해서다.

## 2. Vibe Kanban

### 요약

- 칸반 이슈로 일을 계획하고, 이슈마다 작업 공간(workspace)을 만들어 코딩 에이전트를 돌린다. 작업 공간 하나는 브랜치, 터미널, 개발 서버를 갖는다.
- Claude Code, Codex, Gemini CLI, GitHub Copilot, Amp, Cursor, OpenCode 등 10개가 넘는 에이전트를 바꿔 쓸 수 있다.
- diff에 줄 단위 댓글을 달아 에이전트에게 바로 피드백하고, 화면에서 PR을 만들고 병합한다.
- `npx vibe-kanban` 명령 하나로 로컬에서 뜬다. 백엔드는 Rust, 화면은 TypeScript다.
- 만든 회사가 2026-04-10에 문을 닫았고, 프로젝트는 커뮤니티가 유지하는 오픈소스로 남았다. 원격 서비스(칸반 이슈, 댓글, 프로젝트, 조직)는 없어지고 완전히 로컬 구조로 바뀐다. 로컬 작업 공간은 계속 동작한다.

### 가져올 점

- 일 하나 = 브랜치 하나 = 격리된 작업 공간.
- 명령 하나로 뜨는 로컬 우선 배포.
- 여러 에이전트를 같은 방식으로 실행하는 실행기 추상화.
- diff 줄 댓글을 에이전트 피드백으로 보내는 흐름(처음 버전 다음에 넣는다).

### 버릴 점

- 사람이 에이전트를 하나하나 직접 지휘하는 구조. COW-harness는 사람과 Worker 사이에 Coordinator와 Orchestrator를 두고, 사람은 방향과 결정만 맡는다.
- 호스팅 서비스에 기대는 협업 기능. 게시판 데이터는 처음부터 사용자가 직접 띄운 데이터베이스에 둔다. 서비스가 문을 닫아도 데이터와 기능이 남게 하려는 것이다.

## 3. Agent Swarm

desplega-ai의 `agent-swarm` 저장소(MIT 라이선스)를 읽었다.

### 요약

- 리드 에이전트가 목표를 받아 Worker(Claude Code, Codex, ACP 에이전트 등)에게 나눠 준다. Worker는 각자 Docker 컨테이너에서 돌고, 전체를 `docker compose`로 직접 띄울 수 있다.
- 일의 단위는 작업(task)이다. 상태는 `draft`, `backlog`, `unassigned`, `offered`, `reviewing`, `pending`, `in_progress`, `paused`, `completed`, `failed`, `cancelled`, `superseded`, `skipped`다.
- 작업은 특정 Worker에게 바로 맡기거나(이때 고른 이유를 적어야 한다), 풀에 두어 능력이 맞는 Worker가 가져가게 하거나, 제안(offer)해서 수락·거절을 받는다.
- `dependsOn`에 적은 앞 작업이 모두 `completed`일 때만 다음 작업이 열린다. 앞 작업이 실패하거나 취소되면 뒤 작업도 이유와 함께 실패한다.
- 작업 결과에 JSON Schema(`outputSchema`)를 걸 수 있고, 형식이 맞지 않으면 완료를 거부한다.
- 사람 확인 단계는 승인·거절·시간 초과 갈래로 이어진다. 문서는 "되돌릴 수 없는 단계만 막으라"고 권한다.
- 병합 같은 권한 작업은 `leadOnly` 필드로 리드만 맡게 막는다. 작업 글에서 추론하지 않고 구조로 막는다.
- Worker는 MCP 도구(`poll-task`, `store-progress` 등)로 작업을 받고 진행을 남긴다. 기억(벡터 검색)과 정체성 파일이 세션을 넘어 이어진다.

### 가져올 점

- Worker 결과를 정해진 구조로 받고 스키마로 검사한다(04의 `WorkerResult`).
- 권한이 필요한 일을 글이 아니라 구조(필드와 정책)로 막는다.
- Worker를 고른 이유를 기록한다.
- 앞뒤 의존과 실패 전파.
- 컨테이너로 격리한 Worker와 `docker compose` 배포.

### 버릴 점

- 범위. Slack·메일·스케줄·스크립트·확장까지 다루는 "AI 회사 운영체제"는 COW-harness보다 넓다. COW-harness는 게시판과 저장소 개발에 집중한다.
- 리드 하나가 모든 일을 받는 구조. COW-harness는 사람과의 대화(Coordinator)와 일 하나의 지휘(Orchestrator)를 나눠서, 여러 일의 문맥이 한 대화에 섞이지 않게 한다.
- 무거운 기본 배포. 최소 4 vCPU와 8 GB를 권하고, 예시 배포는 리드 하나와 Worker 11개다. COW-harness의 기본 배포는 Worker 하나로 가볍게 뜨게 한다.

## 4. Agent Client Protocol (ACP)

에이전트 연결 방식을 정하려고 함께 조사했다.

### 요약

- 편집기 같은 클라이언트와 코딩 에이전트 사이의 표준 프로토콜이다. JSON-RPC 2.0을 쓰고, 에이전트는 보통 클라이언트의 하위 프로세스로 돌며 stdio로 말한다.
- v1 흐름: `initialize` → 필요하면 `authenticate` → `session/new` 또는 `session/load` → `session/prompt`. 에이전트는 턴 동안 `session/update` 알림을 보내고, 턴이 끝나면 `session/prompt` 응답에 멈춘 이유(`end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, `cancelled`)를 담는다. 클라이언트는 `session/cancel`로 멈춘다.
- `session/update` 종류에는 메시지 조각(`agent_message_chunk`), 생각 조각(`agent_thought_chunk`), 도구 호출(`tool_call`, `tool_call_update`), 단계 목록(`plan`), 사용량(`usage_update`) 등이 있다.
- 클라이언트 쪽 메서드: 권한 요청(`session/request_permission`)은 필수이고, 파일 읽기·쓰기와 터미널은 선택이다.
- 지원하는 에이전트가 많다. Claude Agent SDK(`claude-agent-acp` 어댑터), Codex CLI(`codex-acp` 어댑터), Gemini CLI, GitHub Copilot CLI, OpenCode, Goose, OpenHands 등이다.
- v2는 2026-12 현재 미리보기다. TypeScript SDK는 `@agentclientprotocol/sdk`(Apache-2.0)다.

### 가져올 점

- 처음 버전에서는 쓰지 않는다. Worker는 COW-harness 안의 Worker 루프로 돈다(04의 4절). 바깥 에이전트 연결을 열 때 이 절을 따른다.
- 그때 하네스가 띄우는 바깥 에이전트는 ACP 클라이언트로 붙인다. 에이전트마다 출력 형식을 따로 해석하지 않아도 된다.
- `session/update`를 게시판 활동으로 옮긴다. 대응 표는 04의 8.1절에 있다.

### 주의할 점

- 권한 요청을 모두 자동으로 승인하면 Worker가 작업 공간 밖을 건드릴 수 있다. 정책으로 작업 공간 안의 파일과 허용한 명령만 승인한다.
- v1과 v2 가운데 무엇으로 시작할지는 바깥 에이전트 연결을 열 때 정한다.

## 5. oh-my-opencode (OmO)

Worker 역할을 나누고 역할마다 모델을 배정하는 방식을 정하려고 조사했다.

### 요약

- OpenCode 플러그인(oh-my-opencode)으로 시작했다. 2026-12 현재 이름은 OmO이고, 저장소는 `code-yeongyu/oh-my-openagent`다. 기본 실행 환경은 pi를 고친 senpi이고, OpenCode판도 따로 있다.
- 메인 에이전트가 `task` 도구로 일을 넘긴다. 일의 종류(category: `quick`, `deep-low`, `deep-high`, `ultrabrain`, `writing` 등)가 모델, 온도, 프롬프트를 정하고, 그 범주의 Worker가 일한다. 조사와 계획 검토는 읽기 전용 에이전트 넷(`explore`, `librarian`, `plan-consultant`, `plan-reviewer`)이 맡는다. 에이전트마다 프롬프트, 모델 사슬, 도구 정책이 따로 있다.
- 모델 사슬은 첫 모델이 기본이고, 나머지는 API 오류가 나면 차례로 옮겨 가는 대체 모델이다. 모델마다 reasoning effort 단계(`low`, `medium`, `high`, `max` 등)를 붙인다.
- `explore`와 `librarian`은 읽기 전용 허용 목록(`read`, `find`, `grep`, `ls`, 고른 `bash`, 읽기 전용 LSP 도구)만 쓴다. 파일을 쓰거나 고치지 못하고, 일을 다시 넘기지도 못한다.
- 비싼 메인 에이전트 옆에 싼 모델을 두고, 쉬운 일은 싼 모델로 보낸다.

### 가져올 점

- 역할마다 기본 모델, 대체 모델 목록, effort를 두는 배정. 04의 `RoleSpec`이 이 모양을 따른다.
- 읽기 전용 역할을 쓰는 역할과 나누고, 도구 정책으로 쓰기를 막는 것. COW-harness는 코드를 읽는 explore와 웹을 찾는 search로 나눈다.
- 일의 종류를 보고 모델을 고르는 것. COW-harness에서는 Orchestrator가 일의 난이도를 보고 고른다(02의 R16).

### 바꾸거나 버릴 점

- 특정 에이전트 실행 환경(OpenCode, senpi)에 기대는 구조는 버린다. COW-harness는 Worker 도구 루프를 AI SDK로 직접 짠다(07).
- 모델 사슬의 기본값은 특정 공급자와 구독 계정을 전제로 한다. COW-harness는 사람이 화면에서 배정을 정하고 바꾼 기록을 남긴다(02의 R17).
- 라이선스는 Sustainable Use License 1.0으로, 내부 업무나 비상업 용도로만 쓰게 하는 소스 공개 라이선스다. 07의 허용 목록에 없으므로 코드는 가져오지 않고 방식만 참고한다.

## 6. 출처

- Linear Developers, "Getting Started": <https://linear.app/developers/agents>
- Linear Developers, "Developing the Agent Interaction": <https://linear.app/developers/agent-interaction>
- Linear Developers, "Interaction Best Practices": <https://linear.app/developers/agent-best-practices>
- Linear Changelog, "New controls for Linear coding agent" (2026-09-24): <https://linear.app/changelog/2026-09-24-new-controls-for-linear-coding-agent>
- Vibe Kanban README: <https://github.com/BloopAI/vibe-kanban>
- Vibe Kanban, "Goodbye bloop" (2026-04-10): <https://www.vibekanban.com/blog/shutdown>
- Agent Swarm README: <https://github.com/desplega-ai/agent-swarm>
- Agent Swarm, "Multi-Agent Orchestration Patterns": <https://github.com/desplega-ai/agent-swarm/blob/main/docs/orchestration-patterns.md>
- Agent Swarm, "MCP Tools Reference": <https://github.com/desplega-ai/agent-swarm/blob/main/MCP.md>
- Agent Client Protocol, v1 "Overview"와 "Prompt Turn": <https://agentclientprotocol.com/protocol/overview>, <https://agentclientprotocol.com/protocol/prompt-turn>
- Agent Client Protocol, "Agents": <https://agentclientprotocol.com/get-started/agents>
- OmO README: <https://github.com/code-yeongyu/oh-my-openagent>
- OmO, "Features Reference": <https://github.com/code-yeongyu/oh-my-openagent/blob/dev/docs/reference/features.md>
- OmO LICENSE: <https://github.com/code-yeongyu/oh-my-openagent/blob/dev/LICENSE.md>
