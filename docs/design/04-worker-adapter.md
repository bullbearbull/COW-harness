# Worker 어댑터

Worker마다 부르는 길, 결과가 오는 곳, 한도가 다르다. 어댑터는 그 차이를 한 인터페이스 뒤에 감춘다. Orchestrator는 어느 Worker든 `worker_call`로 부르고, 결과는 늘 같은 `WorkerResult`로 받는다.

## 1. Worker 설정

Worker 하나는 설정 하나로 정의한다. 게시판에서 `@<id>`로 부르는 이름이 `id`다.

```ts
interface WorkerSpec {
  id: string;                       // 예: "claude-code"
  displayName: string;
  connection: "process" | "remote" | "manual";
  capabilities: ("code" | "review" | "research" | "docs" | "ui")[]; // "code"가 있으면 브랜치에 쓰는 Worker(02의 P2)
  branchPrefix?: string;            // 코드를 바꾸는 Worker는 필수(검토 필요, 02의 P3). 예: "claude-code/"
  limits: {
    maxRunMinutes: number;          // 한 번 실행 한도
    maxConcurrent: number;          // 동시에 열 수 있는 세션 수
    maxDirectiveChars?: number;     // Worker가 읽는 지시·명세 길이 한도
    budget?: {
      unit: "credit" | "usd" | "requests";
      resetCron?: string;           // 하루 사용량처럼 주기적으로 초기화되면
      alertBelow?: number;          // 남은 양이 이보다 적으면 알린다
    };
  };
  rules: string;                    // 모든 지시에 붙는 Worker 규칙 블록
  setup?: string[];                 // 작업 공간 준비 명령(도구 설치 등)
  process?: ProcessConfig;
  remote?: RemoteConfig;
  manual?: ManualConfig;
}
```

- Worker는 PR을 열지 않는다. 이것은 설정으로 바꿀 수 없다(02의 R5).
- `rules`에는 그 Worker에게 늘 필요한 규칙을 적는다. 예: 저장소 이름, 바꿔도 되는 범위, 커밋 메시지 형식, 공개 글 금지 항목, 막히면 묻고 멈출 것. 엔진이 지시마다 붙이므로 Orchestrator가 빠뜨릴 수 없다.
- Worker별 함정과 부르는 요령은 프로젝트 기억의 Worker 주제 문서에 쌓는다. Orchestrator는 Worker를 부르기 전에 그 문서를 읽는다.

## 2. 어댑터 인터페이스

```ts
interface WorkerAdapter {
  readonly spec: WorkerSpec;
  health(): Promise<{ ok: boolean; detail?: string }>;
  start(run: RunContext): Promise<RunHandle>;
  prompt(handle: RunHandle, text: string): Promise<void>;  // 같은 세션에 말을 더한다
  cancel(handle: RunHandle, reason: string): Promise<void>;
}

interface RunContext {
  sessionId: Id;
  directive: string;          // Worker가 따를 지시. 부른 댓글, 이슈 본문의 @호출이나 delegate 지정이면 이슈 본문(05의 4절)
  context: string;            // 이슈 명세, 참고 댓글, Worker 규칙 (05의 문맥 형식)
  workspace?: {
    repo: string;             // 예: "owner/name"
    baseRef: string;          // 예: "main"
    branch: string;           // 접두어가 붙은 브랜치
    resumeFrom?: string;      // 고칠 때 이어받을 원격 head
  };
  deadline: string;           // maxRunMinutes로 계산한 시각
  emit(activity: ActivityInput): void;   // 활동을 게시판으로 보낸다
  finish(result: WorkerResult): void;    // 세션을 끝낸다
}

interface RunHandle { sessionId: Id; externalUrl?: string }
```

활동 입력은 게시판의 활동 종류(05)와 같다. `thought`, `action`, `elicitation`, `response`, `error`이고, `prompt`는 사람이나 Orchestrator 쪽에서만 만든다.

## 3. Worker 결과

Worker의 마지막 응답은 아래 구조를 따른다. 엔진이 스키마로 검사하고, 맞지 않으면 세션을 끝내지 않고 Worker에게 다시 형식을 요청한다.

```ts
interface WorkerResult {
  status: "done" | "needs_input" | "failed";
  summary: string;
  branch?: string;              // 코드를 바꿨으면 필수. patch로 돌려주면 엔진이 푸시한 뒤 채운다
  headSha?: string;
  filesChanged?: string[];
  checks?: { command: string; exitCode: number; note?: string }[];
  risks?: string[];
  questions?: string[];         // needs_input이면 필수
  patch?: { attachmentId: Id; sha256: string };  // 브랜치 대신 패치나 git bundle로 돌려주는 Worker(4.2의 engine 방식 등)
}
```

Worker의 보고는 `external` 신뢰 수준이다. Orchestrator는 `branch`, `headSha`, `filesChanged`를 그대로 믿지 않고 `repo_branch_verify`로 원격에서 다시 확인한다. 엔진이 대신 푸시하는 Worker(프로세스, 원격의 `engine` 방식)는 이 세 값을 엔진이 git에서 직접 채운다.

## 4. 세 가지 연결 방식

### 4.1 프로세스 (Agent Client Protocol)

하네스가 Worker를 하위 프로세스로 띄우고 ACP 클라이언트로 말한다. Claude Code, Codex, Gemini CLI, OpenCode처럼 ACP를 지원하는 에이전트가 여기에 붙는다.

```ts
interface ProcessConfig {
  command: string;              // 예: "claude-agent-acp", "codex-acp", "opencode"
  args?: string[];              // 예: ["acp"]
  envAllow: string[];           // 넘겨 줄 환경 변수 이름. 그 밖은 지운다
  permission: {
    writeInsideWorkspace: true;   // 작업 공간 안 파일 쓰기는 허락
    commands: "allowlist" | "any-in-sandbox";
    allow?: string[];             // allowlist일 때 허락할 명령 접두어
    network: "none" | "model-only" | "open";
  };
}
```

실행 순서:

1. 러너가 브랜치의 worktree를 준비한다. 처음이면 `baseRef`에서 worktree를 만들고 `branch`를 체크아웃한다. 고칠 때는 그 브랜치의 worktree를 다시 쓰고, head가 `resumeFrom`과 같은지 확인한다(5절). `setup` 명령을 돌린다.
2. 에이전트를 띄우고 `initialize`, `session/new`(작업 디렉터리는 worktree)를 보낸다.
3. `session/prompt`로 `context`와 `directive`를 보낸다. 끝에는 `WorkerResult` 형식으로 답하라는 요청과, 커밋은 하되 푸시는 하지 말라는 규칙이 붙는다. 10초 첫 활동 감시는 이 요청을 보낸 때부터 재고, Worker가 보낸 `session/update`만 센다. 러너나 엔진이 만든 활동은 세지 않는다.
4. 턴이 끝나면 러너가 worktree를 본다. 커밋하지 않은 변경이 남아 있으면 Worker에게 정리를 요청한다. 브랜치가 접두어 밖이면 결과를 받지 않는다(P3).
5. 엔진이 브랜치의 커밋을 엔진 전용 저장소로 가져온다(7절). 거기서 푸시할 커밋마다 내용과 메시지에 비밀값 검사(P6)를, 커밋 메시지와 브랜치 이름에 경계 검사(P5)를 한다. 걸린 커밋이 있으면 그 커밋부터는 푸시하지 않고, 값을 가린 채 Orchestrator와 사람에게 알린다. 세션이 열려 있으면 Worker에게 걸린 커밋부터 다시 써서 그 값을 기록에서 빼라고 요청하고(어느 커밋의 어느 파일인지만 알린다), 고친 커밋을 다시 가져와 처음부터 검사한다. 세션이 끝났거나 Worker가 정해진 횟수 안에 고치지 못하면, 걸린 첫 커밋 앞의 통과한 커밋까지만 푸시하고 worktree의 브랜치를 그 커밋(통과한 커밋이 없으면 마지막으로 푸시한 head, 처음이면 `baseRef`)으로 되돌린다. 엔진 전용 저장소에 가져온 거부된 커밋도 지운다. 거부된 커밋은 푸시한 적이 없으므로 원격 기록은 바뀌지 않고, 다시 고칠 때는 원격 head가 있으면 `resumeFrom`에서, 없으면 `baseRef`에서 시작한다. 모두 통과하면 자기 토큰으로 푸시하고, git에서 읽은 `branch`, `headSha`, `filesChanged`를 결과에 채운다. 세션이 취소되거나 한도로 끝나도 엔진은 worktree에 남은 커밋에 이 단계를 돌린다.

브랜치에 쓰지 않는 세션(조사, 리뷰. 02의 P2)도 같은 순서를 따르되 세 가지가 다르다. 1단계에서는 브랜치를 체크아웃하지 않고 5절의 분리된 worktree를 받는다. 3단계에는 커밋 규칙 대신 파일을 바꾸지 말라는 규칙이 붙는다. 4·5단계는 하지 않는다. worktree에 남은 변경이나 커밋은 가져오지도 푸시하지도 않고, 세션이 끝날 때 worktree와 함께 버린다. 결과는 `summary`, `checks`, `risks`, `questions`로 돌려준다. 결과에 `branch`, `headSha`, `filesChanged`, `patch` 가운데 하나라도 있으면 3절처럼 다시 형식을 요청한다.

ACP 알림을 게시판 활동으로 옮기는 규칙:

| ACP | 게시판 |
| --- | --- |
| `agent_thought_chunk` | 조각을 모아 임시 `thought` |
| `agent_message_chunk` | 조각을 모아 턴 끝의 `response` 본문으로 |
| `tool_call`, `tool_call_update` | `action`(제목은 `action`, 입력 요약은 `parameter`, 끝나면 `result`) |
| `plan` | 세션의 `plan`을 통째로 바꿈 |
| `usage_update` | 세션 사용량(예산 계산에 씀) |
| `session/request_permission` | 정책 안이면 엔진이 허락. 밖이면 거절하고 `elicitation`으로 Orchestrator에게 알림 |
| 멈춘 이유 `end_turn` | `WorkerResult`를 검사한 뒤 `response` |
| 멈춘 이유 `max_tokens`, `max_turn_requests`, `refusal` | `error` |
| 멈춘 이유 `cancelled` | 세션 `canceled` |

처음 버전에서 붙일 프로세스 Worker:

| Worker | 실행 명령 | 인증 |
| --- | --- | --- |
| Claude Code | `claude-agent-acp` 어댑터 | Worker 컨테이너의 Anthropic 인증 |
| 로컬 모델 | ACP를 지원하는 에이전트(후보: OpenCode)를 OpenAI 호환 서버(Ollama, llama.cpp server, vLLM 등)에 연결 | 없음(로컬) |

Codex(`codex-acp` 어댑터)와 Gemini CLI(`gemini --acp`)는 같은 방식으로 설정만 더하면 된다.

### 4.2 원격 에이전트

에이전트가 자기 인프라에서 돌고, 게시판과는 웹훅과 API로 말한다. Linear의 에이전트 모델과 같은 모양이다.

```ts
interface RemoteConfig {
  webhookUrl: string;            // 세션 이벤트를 받을 주소
  signingSecretRef: string;      // 웹훅 서명 비밀값의 이름(값은 비밀 저장소에)
  repoAccess: "engine" | "self";  // engine(기본): 커밋을 올리면 엔진이 검사 뒤 푸시. self: 에이전트가 자기 권한으로 푸시
}
```

- 게시판은 `session.created`, `session.prompted`, `session.canceled`를 HMAC 서명과 함께 보낸다. 받는 쪽은 5초 안에 응답하고, 10초 안에 첫 활동을 보내야 한다.
- 에이전트는 프로젝트 하나에만 쓸 수 있는 토큰으로 `POST /api/sessions/:id/activities`를 부른다. 마지막 `response`에 `WorkerResult`를 담는다.
- `repoAccess`가 `engine`이면 에이전트는 커밋을 git bundle로 만들어 첨부로 올리고 `WorkerResult.patch`에 적는다. 엔진은 그 커밋을 프로세스 Worker와 같이 엔진 전용 저장소에서 검사한 뒤 푸시한다(4.1의 5번). 기본값이다.
- `self`는 자기 권한으로만 푸시할 수 있는 에이전트를 위한 것이다. 이때 브랜치 이름, 커밋 메시지, 커밋 내용은 경계 검사(P5)와 비밀값 검사(P6)보다 먼저 저장소 호스트에 닿는다. 그래서 `self`는 프로젝트 설정에서 이 위험을 받아들인다고 적어야 켜진다. 저장소 호스트가 푸시 단계에서 막는 기능(브랜치 이름·커밋 메시지 규칙, 비밀값 푸시 차단)을 제공하면 함께 켠다.
- `self`로 올라온 브랜치는 Orchestrator가 `repo_branch_verify`로 확인한다. 접두어, 범위, 경계 검사를 통과하지 못한 브랜치로는 PR을 열지 않고, 그 브랜치를 지울지는 결정 카드로 묻는다(P1).

### 4.3 수동 중계

사람 컴퓨터의 데스크톱 앱처럼 하네스가 직접 부를 수 없는 에이전트다.

```ts
interface ManualConfig {
  relayTemplate: string;   // 사람이 그 앱에 붙여 넣을 한 문장의 틀
  resultVia: "board-api" | "paste";
}
```

- 세션을 열면 엔진이 지시를 이슈 댓글로 남기고, 사람에게 붙여 넣을 한 문장을 보여 준다. 예: "게시판 이슈 APP-12의 최신 지시대로 진행해 주세요."
- 결과는 그 에이전트가 게시판 API(MCP 도구 포함)로 남기거나(`board-api`), 사람이 붙여 넣는다(`paste`).
- 사람이 중간에 있으므로 첫 응답 감시 시간을 길게 잡는다(설정으로 정한다).

## 5. 작업 공간과 브랜치

- 프로세스 Worker의 브랜치마다 git worktree 하나를 둔다. git은 한 브랜치를 두 worktree에서 함께 체크아웃하지 못하므로, 같은 브랜치를 고치는 다음 세션은 새 worktree를 만들지 않고 이 worktree를 다시 쓴다. 한 이슈에서 브랜치에 쓰는 열린 세션은 하나이고 브랜치는 이슈 하나에만 속하므로(P2), 두 세션이 한 worktree에 함께 쓰는 일은 없다. 브랜치에 쓰지 않는 세션(조사, 리뷰)에는 엔진이 분리된(detached) worktree를 따로 만들어 주고 세션이 끝나면 지운다. 출발점은 이슈의 짝 브랜치의 원격 head이고, 짝 브랜치가 없으면 `baseRef`다. 짝 브랜치가 아직 한 번도 푸시되지 않았고 브랜치에 쓰는 세션의 턴이 진행 중이면, 그 턴이 끝나 4.1의 실행 순서 5단계를 마칠 때까지 새 세션을 `pending`으로 둔다. 턴이 끝나도 원격 head가 없으면 `baseRef`에서 만든다. 그래서 리뷰는 언제나 푸시된 변경을 본다.
- worktree는 PR이 병합되거나 닫힐 때 지운다. PR 없이 이슈가 Done이나 Canceled로 가도 지운다.
- 브랜치 이름은 `<branchPrefix><slug>`다. `slug`는 Orchestrator가 `worker_call`에 영어 소문자와 `-`로 넘기고, 없으면 엔진이 짧은 무작위 이름을 만든다. 게시판 이슈 키나 제목을 넣지 않는다. 엔진은 브랜치 이름을 이슈에 묶기 전에 경계 검사(P5)를 한다. 걸리면 `worker_call`을 `invalid_input`으로 거부하고 묶지 않으므로, Orchestrator는 다른 `branchSlug`로 다시 부른다. 이슈와 브랜치는 하나씩 짝을 이룬다. 이슈의 다음 호출은 같은 브랜치를 쓰고, 다른 이름을 넘기거나 다른 이슈가 쓰는 이름이면 엔진이 `conflict`로 거부한다(P2).
- 고칠 때는 같은 Worker를 같은 브랜치로 다시 부른다. `resumeFrom`에 원격 head를 넘기고, 강제 푸시 없이 그 위에 커밋한다. 그러면 열린 PR이 그대로 갱신된다.
- 다른 Worker로 넘길 때는(P2의 넘기기) 엔진이 먼저 이전 세션이 worktree에 남긴 커밋을 4.1의 실행 순서 5단계로 검사해 푸시한다. 그다음 `<새 Worker의 branchPrefix><이전 slug>` 브랜치를 이전 브랜치의 원격 head(없으면 `baseRef`)에서 만든다. 이름이 이미 있으면 짧은 무작위 꼬리를 붙인다. 이슈의 짝 브랜치를 새것으로 바꾸고, 이전 브랜치의 worktree는 지운다. 새 Worker의 첫 세션은 새 브랜치에서 처음 준비하는 것처럼 시작한다. 이전 브랜치로 연 PR이 있으면 엔진이 그 PR과 이슈의 연결을 `closes`에서 `links`로 바꾼다. 그래서 이전 PR이 병합되어도 이슈가 Done으로 가지 않는다. Orchestrator는 새 브랜치로 PR을 다시 열고, 이전 브랜치를 지울지는 결정 카드로 묻는다(P1).

## 6. 감시와 한도

| 상황 | 엔진이 하는 일 |
| --- | --- |
| 지시를 보내고 10초 안에 Worker가 보낸 첫 활동이 없음 | 세션을 응답 없음으로 표시하고 Orchestrator에 알린다 |
| `active` 세션에 30분 동안 활동이 없음 | `stale`로 표시한다. 새 활동이 오면 그 활동으로 상태를 다시 정한다 |
| `maxRunMinutes`를 넘음 | 세션을 취소하고 `error`로 끝낸다. 남은 커밋은 4.1의 실행 순서 5단계로 검사해 푸시한다 |
| `maxConcurrent`에 닿음 | 새 세션을 `pending`으로 두고, 자리가 나면 시작한다 |
| 예산이 `alertBelow` 아래 | Orchestrator와 사람에게 알린다 |
| 같은 이슈에서 같은 실패가 되풀이됨 | 같은 호출을 반복하지 않고, Orchestrator가 일을 보류하거나 다른 Worker로 옮긴다 |

예산은 어댑터가 사용량을 알려 주면(`usage_update` 등) 그 값으로, 알려 주지 않으면 사람이 화면에서 적은 잔액 차이로 계산한다.

## 7. 보안

- 저장소 호스트 토큰은 엔진에만 있다. 프로세스 Worker 환경에는 그 에이전트의 모델 인증만 넘긴다(`envAllow`).
- 엔진은 Worker가 쓸 수 있는 worktree에서 바로 푸시하지 않는다. 커밋을 엔진만 쓰는 저장소(`data` 볼륨)로 가져와 거기서 푸시한다. 그래서 Worker가 바꾼 git 설정, 원격 주소, 훅이 엔진의 푸시에 끼어들지 못한다.
- 푸시 주소는 프로젝트 설정의 저장소 주소에서만 온다. 토큰은 그 호스트에만 쓰는 자격 증명으로 푸시 명령 하나에만 넘긴다. 가져오기와 푸시는 훅을 끈 채 돌린다(`core.hooksPath`를 비우고 `--no-verify`).
- 저장소 주소는 `https`나 `ssh`만 받고, 푸시할 때 리디렉션을 따라가지 않는다(`http.followRedirects=false`). 그래서 토큰이 평문 연결이나 다른 호스트로 가지 않는다.
- Worker 컨테이너의 네트워크는 기본으로 모델 API만 연다(`model-only`). 의존성 설치처럼 더 열어야 하면 Worker 설정에서 바꾼다.
- Worker 문맥에는 Coordinator와 사람의 대화 원본을 넣지 않는다(P10).
- Worker 결과는 비밀값 검사를 거친 뒤에 게시판과 이벤트 기록에 들어간다(P6).
