# Worker 루프와 역할

Worker는 COW-harness 안의 Worker 루프로 돈다. 역할마다 도구 묶음, 모델 배정, 한도가 다르다. Orchestrator는 어느 역할이든 `worker_call`로 부르고, 결과는 늘 같은 `WorkerResult`로 받는다. 바깥 에이전트(ACP 프로세스, 원격, 수동)는 다음 버전에 같은 인터페이스 뒤에 붙는다(8절).

## 1. 역할 설정

역할 하나는 설정 하나로 정의한다. 게시판에서 `@worker`처럼 부르는 이름이 `id`다.

```ts
type RoleId = "worker" | "explore" | "search" | "demo-tester";
type Effort = "low" | "medium" | "high" | "max";

interface RoleSpec {
  id: RoleId;
  displayName: string;
  defaultModel: string;             // 모델 커넥터에 등록한 모델 이름. 배정값이라 05의 model_assignment에서 온다(02의 R17)
  fallbackModels: string[];         // 한도에 닿거나 공급자가 멈출 때 옮겨 갈 모델. 차례대로(02의 R8)
  effort: {
    default: Effort;                // 배정값. defaultModel과 같이 model_assignment에서 온다
    allowed: Effort[];              // Orchestrator가 이번 호출에 고를 수 있는 범위
  };
  tools: ToolName[];                // 역할별 도구 묶음(아래 표)
  writesBranch: boolean;            // worker만 참(02의 P2)
  limits: {
    maxRunMinutes: number;          // 한 번 실행 한도
    maxSteps: number;               // 한 번 실행에서 모델이 답한 횟수(한 답에 여러 도구를 불러도 1회)
    maxConcurrent: number;          // 동시에 열 수 있는 세션 수
    maxDirectiveChars?: number;     // Worker가 읽는 지시·명세 길이 한도
    budget?: {                      // 비용 한도
      unit: "usd" | "tokens";
      allowance?: number;           // 같은 단위의 주기당 총량
      resetCron?: string;           // 하루 사용량처럼 주기적으로 초기화되면
      alertBelow?: number;          // 남은 양이 이보다 적으면 알린다
    };
  };
  rules: string;                    // 모든 지시에 붙는 규칙 블록
  setup?: string[];                 // 작업 공간 준비 명령(의존성 설치 등)
}
```

| 역할 | 도구 | 쓰기 |
| --- | --- | --- |
| `worker` | 파일 읽기·쓰기, 셸(허용한 명령), git 커밋, 코드 검색 | 이슈 브랜치에 커밋한다 |
| `explore` | 파일 읽기, 코드 검색, 읽기 전용 git | 없음 |
| `search` | 웹 검색, 페이지 읽기 | 없음. 파일을 쓰지 않는다 |
| `demo-tester` | 앱 실행(확인 명령 묶음의 `demo` 항목), 브라우저 조작, 스크린샷 | 없음. 파일을 쓰지 않는다 |

- Orchestrator가 이번 호출에 고를 수 있는 모델은 `defaultModel`과 `fallbackModels`이고, effort는 `effort.allowed`다. 그 밖을 고르면 `worker_call`이 `forbidden`으로 거부된다(03의 5절).
- effort는 공통 단계로 두고, 모델 커넥터가 공급자별 설정(생각 예산, reasoning effort 등)으로 옮긴다. effort를 지원하지 않는 모델이면 무시하고, 화면에는 "지원 안 함"으로 보인다.
- `writesBranch`는 worker만 참이다. Worker는 PR을 열지 않고 푸시하지도 않는다. 이것들은 설정으로 바꿀 수 없다(02의 R4, R5).
- `rules`에는 그 역할에게 늘 필요한 규칙을 적는다. 예: 저장소 이름, 바꿔도 되는 범위, 커밋 메시지 형식, 공개 글 금지 항목, 막히면 묻고 멈출 것. 엔진이 지시마다 붙이므로 Orchestrator가 빠뜨릴 수 없다.
- 역할·모델별 함정과 부르는 요령은 프로젝트 기억의 주제 문서에 쌓는다. Orchestrator는 Worker를 부르기 전에 그 문서를 읽는다.

## 2. Worker 인터페이스

처음 버전의 구현은 내장 Worker 루프(4절) 하나다. 인터페이스는 남겨 두어, 다음 버전의 바깥 에이전트(8절)가 같은 자리(엔진의 `ports.ts`)에 붙게 한다.

```ts
interface WorkerAdapter {
  readonly role: RoleSpec;
  health(): Promise<{ ok: boolean; detail?: string }>;
  start(run: RunContext): Promise<RunHandle>;
  prompt(handle: RunHandle, text: string): Promise<void>;  // 같은 세션에 말을 더한다
  cancel(handle: RunHandle, reason: string): Promise<void>;
}

interface RunContext {
  sessionId: Id;
  role: RoleId;
  model: string;              // 이번 세션의 모델. worker_call의 model, 없으면 역할의 배정값
  effort?: Effort;            // 모델이 effort를 지원하지 않으면 비운다
  directive: string;          // Worker가 따를 지시. 부른 댓글, 이슈 본문의 @호출이나 delegate 지정이면 이슈 본문(05의 4절)
  context: string;            // 이슈 명세, 참고 댓글, 역할 규칙 (05의 문맥 형식)
  workspace?: BranchWorkspace | DetachedWorkspace;  // 저장소가 필요 없는 세션(예: search)은 비운다
  deadline: string;           // maxRunMinutes로 계산한 시각
  emit(activity: ActivityInput): void;   // 활동을 게시판으로 보낸다
  finish(result: WorkerResult): void;    // 세션을 끝낸다
}

// 브랜치에 쓰는 세션(worker). 이슈의 짝 브랜치를 체크아웃한다
interface BranchWorkspace {
  kind: "branch";
  repo: string;               // 예: "owner/name"
  baseRef: string;            // 예: "main"
  branch: string;             // 이슈의 짝 브랜치. 예: "cow/safari-export"
  resumeFrom?: string;        // 이어 갈 원격 head
  unpushedRefs?: string[];    // 이슈에 남은, 올리지 못한 커밋의 ref 목록 (4절 5단계)
}

// 브랜치에 쓰지 않는 세션(explore, demo tester). 브랜치 없이 커밋 하나에서 연다
interface DetachedWorkspace {
  kind: "detached";
  repo: string;
  baseRef: string;
  startFrom: string;          // 읽기 시작점. 정하는 규칙은 5절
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
  branch?: string;              // 코드를 바꿨으면 필수. 엔진이 푸시한 뒤 git에서 읽어 채운다
  headSha?: string;
  filesChanged?: string[];
  checks?: { command: string; exitCode: number; note?: string }[];
  risks?: string[];
  questions?: string[];         // needs_input이면 필수
  patch?: { attachmentId: Id; sha256: string };  // 다음 버전의 바깥 에이전트만 쓴다(8.2). 내장 루프는 쓰지 않는다
}
```

Worker의 보고는 `external` 신뢰 수준이다. Orchestrator는 `branch`, `headSha`, `filesChanged`를 그대로 믿지 않고 `repo_branch_verify`로 원격에서 다시 확인한다. 내장 Worker 루프에서는 이 세 값을 엔진이 git에서 직접 채운다(4절 5단계).

브랜치에 쓰지 않는 역할의 결과는 `summary`, `checks`, `risks`, `questions`만 담는다. `branch`, `headSha`, `filesChanged`, `patch` 가운데 하나라도 있으면 다시 형식을 요청한다.

## 4. 내장 Worker 루프

처음 버전의 Worker는 모두 엔진 안의 이 루프로 돈다. 모델 호출은 엔진이 하고, 도구 실행은 러너가 한다.

1. 러너가 작업 공간을 준비한다. worker 역할이면 이슈 브랜치의 worktree를 준비한다. 처음이면 `baseRef`에서 worktree를 만들고 `branch`를 체크아웃한다. 이어 갈 때는 그 브랜치의 worktree를 다시 쓰고, head가 `resumeFrom`과 같은지 확인한다. 다르면(예: 다른 쪽에서 원격 브랜치에 푸시함) 엔진이 `resumeFrom` 커밋을 작업 공간 저장소로 가져다 두고, 러너가 브랜치를 그 커밋으로 옮긴다. 마무리가 끝난 worktree에는 커밋하지 않은 변경이 없고, 올리지 못한 커밋은 5단계에서 따로 남겨 두었으므로 잃는 것이 없다(5절). `unpushedRefs`가 있으면 엔진이 그 커밋도 같은 이름의 ref로 작업 공간 저장소에 넣어 둔다. 브랜치에 쓰지 않는 역할은 5절의 분리된 worktree를 받는다. 역할의 `setup` 명령을 돌린다.
2. 엔진이 모델 커넥터로 도구 루프를 돈다. 첫 요청에는 `context`, `directive`, 역할의 도구 정의가 들어가고, 끝에는 `WorkerResult` 형식으로 답하라는 요청이 붙는다. worker 역할에는 커밋은 하되 푸시는 하지 말라는 규칙이, 나머지 역할에는 파일을 바꾸지 말라는 규칙이 붙는다. 모델 키는 엔진에만 있다. 모델 커넥터는 모델 이름과 effort를 공급자 설정으로 옮기고, 호출마다 `model.turn`을 남긴다(02의 R15). 10초 첫 활동 감시는 첫 요청을 보낸 때부터 잰다.
3. 모델이 도구를 부르면, 엔진이 정책으로 검사한다. 역할의 도구 묶음 안인지, 경로가 작업 공간 안인지, 셸 명령이 허용 목록 안인지 본다. 통과하면 러너가 작업 공간 안에서 실행하고 결과를 돌려준다. 막히면 실행하지 않고, 막은 규칙을 도구 결과로 모델에 돌려준다. 러너는 작업 공간 밖을 건드리지 못한다. search의 웹 검색은 러너가 아니라 엔진이 검색 공급자 API로 부르고, 결과만 모델에 넘긴다(7절).
4. 루프에서 일어난 일을 게시판 활동으로 옮긴다(아래 표).
5. 턴이 끝나면 worker 역할은 마무리를 한다. 먼저 러너가 그 세션이 작업 공간에서 띄운 도구 프로세스(백그라운드로 띄운 것 포함)를 모두 멈추고, 모두 끝났는지 확인한다. 세션이 취소, 오류, 한도로 끝났을 때도 같다. 확인하기 전에는 검사도, 커밋하지 않은 변경을 버리는 일도 시작하지 않는다. 아래에서 Worker에게 정리나 커밋 다시 쓰기를 요청했으면, 그 일이 끝난 뒤 다음 검사로 가기 전에 다시 모두 멈추고 확인한다. 브랜치를 놓기 직전에도 한 번 더 확인한다. 그래서 브랜치를 놓은 뒤에 앞 세션의 프로세스가 worktree에 쓰는 일이 없다. 그다음 러너가 worktree를 본다. 커밋하지 않은 변경이 남아 있으면, 세션이 열려 있을 때는 Worker에게 정리를 요청한다. 세션이 이미 끝났거나(취소, 오류, 한도) Worker가 정해진 횟수 안에 정리하지 못하면, 엔진은 그 변경을 커밋하지 않고 버린다. 버린 파일 목록은 세션 활동에 남겨 Orchestrator가 볼 수 있게 한다. 커밋된 것만 다음 검사로 간다. worktree의 브랜치가 이슈의 짝 브랜치가 아니면 결과를 받지 않는다(P3). 그다음 엔진이 브랜치의 커밋을 엔진 전용 저장소로 가져온다(7절). 거기서 푸시할 커밋마다 내용과 메시지에 비밀값 검사(P6)를, 커밋 메시지와 브랜치 이름에 경계 검사(P5)를 한다. 걸린 커밋이 있으면 그 커밋부터는 푸시하지 않고, 값을 가린 채 Orchestrator와 사람에게 알린다. 세션이 열려 있으면 Worker에게 걸린 커밋부터 다시 써서 그 값을 기록에서 빼라고 요청하고(어느 커밋의 어느 파일인지만 알린다), 고친 커밋을 다시 가져와 처음부터 검사한다. 세션이 끝났거나 Worker가 정해진 횟수 안에 고치지 못하면, 걸린 첫 커밋 앞의 통과한 커밋까지만 푸시하고 worktree의 브랜치를 그 커밋(통과한 커밋이 없으면 마지막으로 푸시한 head, 처음이면 `baseRef`)으로 되돌린다. 엔진 전용 저장소에 가져온 거부된 커밋도 지운다. 거부된 커밋은 푸시한 적이 없으므로 원격 기록은 바뀌지 않고, 다시 고칠 때는 원격 head가 있으면 `resumeFrom`에서, 없으면 `baseRef`에서 시작한다. 모두 통과하면 엔진이 자기 토큰으로 이슈의 짝 브랜치에 푸시하고, git에서 읽은 `branch`, `headSha`, `filesChanged`를 결과에 채운다. 작업 시작 시 고정한 기준과 기대 원격 head를 사용하고, 원격 head가 다르면 덮어쓰지 않는다. 푸시 결과가 불명이면 원격을 다시 읽어 검증한 후보 커밋과 같을 때만 성공으로 정산한다. 후보를 확인하지 못하면 같은 푸시를 재전송하지 않으며, 거부 사유를 먼저 기록한다. 발행하지 못했으면 검사를 통과했지만 올리지 못한 커밋을 엔진 전용 저장소의 ref(`refs/cow/unpushed/<세션 id>`)로 남기고, worktree의 브랜치를 마지막으로 푸시한 head로, 푸시한 적이 없으면 `baseRef`로 되돌린다. 오류 종류와 남긴 ref는 Orchestrator와 사람에게 알린다. ref 이름은 세션 id로 정해지므로, 엔진이 ref를 남긴 뒤 기록하기 전에 멈췄다가 마무리를 다시 돌 때도 그 ref가 있는지 보고 기록에 적는다. 엔진은 이슈마다 올리지 못한 ref 목록을 두고 마무리 기록에서 ref를 더한다. 다음 worker 세션은 이 목록을 `unpushedRefs`로 받고, 지시에 따라 그 커밋을 `resumeFrom` 위로 다시 가져올 수 있다. 다시 가져온 커밋도 이 단계의 검사를 처음부터 거친다. 세션이 받은 ref는 그 세션의 마무리가 푸시에 성공해야 목록에서 빠진다. 세션이 취소되거나 푸시하지 못하고 끝나면 그 ref는 목록에 남아 다음 세션에 다시 간다. 목록의 ref는 이슈가 Done이나 Canceled가 되면 지운다. 세션이 취소되거나 한도로 끝나도 엔진은 worktree에 남은 커밋에 이 단계를 돌린다. 마무리 중에 비밀값 검사나 경계 검사로 거부한 커밋이 하나라도 있었으면, 브랜치를 놓기 전에 엔진이 이슈 브랜치의 저장소와 worktree를 지우고 새로 만든다. 걸린 내용은 그 저장소의 git 기록(reflog, 닿지 않는 객체, Worker가 만든 다른 ref)에 남을 수 있고, Worker의 셸과 git은 그것을 읽을 수 있다고 보기 때문이다. 새 저장소에는 엔진 전용 저장소에서 검사를 통과한 커밋만 넣고, 브랜치는 마지막으로 푸시한 head(푸시한 적이 없으면 `baseRef`)에서 시작한다. 마무리가 끝나면 엔진이 그 사실, 푸시한 head, 남긴 ref가 있으면 그 이름을 이벤트 기록에 남긴다. 전부 푸시했든, 일부만 푸시했든, 푸시할 커밋이 없었든, 푸시하지 못해 커밋을 따로 남겼든 이 기록이 남으면 마무리가 끝난 것이고, 02의 P2는 이 기록을 보고 브랜치를 놓는다. 엔진이 푸시한 뒤 기록하기 전에 멈추면, 다시 시작할 때 저장된 후보와 원격 head를 비교해 정산하며 푸시를 재전송하지 않는다. 필요한 검증용 ref가 사라졌으면 누락을 기록하고 발행하지 않는다. 그 세션의 활동에 거부한 커밋이 남아 있으면 작업 공간도 다시 만든다. 작업 공간을 지운 뒤 다시 만들기 전에 멈춰 이슈 저장소나 worktree가 없으면, 러너가 worktree를 보기 전에 먼저 다시 만든다. 원격 head가 이미 검사를 통과한 커밋과 같으면 푸시를 건너뛰고 기록만 남긴다.

브랜치에 쓰지 않는 역할은 5단계를 하지 않는다. worktree에 남은 변경이나 커밋은 가져오지도 푸시하지도 않고, 세션이 끝날 때 worktree와 함께 버린다.

루프를 게시판 활동으로 옮기는 규칙:

| 루프 | 게시판 |
| --- | --- |
| 모델의 생각(추론 요약, 중간 글) | 임시 `thought` |
| 도구 호출 | `action`(제목은 도구 이름, 입력 요약은 `parameter`, 끝나면 `result`) |
| 정책이 막은 도구 호출 | `action`의 `result`에 막은 규칙을 적는다 |
| 턴 끝(모델이 도구를 부르지 않고 답함) | `WorkerResult`를 검사한 뒤 `response` |
| 모델 호출 오류(공급자 오류, 길이 한도, 거절), `maxSteps`를 넘음 | `error` |
| 취소 | 세션 `canceled` |
| 토큰과 비용 | 세션 사용량. 모델 커넥터의 `model.turn`에서 모은다(6절) |

## 5. 작업 공간과 브랜치

**현재 기본 운영 경로(읽기 전용):** Explore처럼 저장소를 읽는 Worker는 미리 준비된 깨끗한 detached checkout을 빌린다. 엔진은 이슈의 브랜치(없으면 프로젝트 기준 브랜치)의 정확한 커밋을 확인하고, 러너는 준비 시점과 각 읽기에서 같은 커밋과 checkout 상태를 검증한다. 검증에 실패하면 읽지 않는다. 세션이 끝나면 엔진은 빌린 기록만 해제하며 checkout을 생성하거나 옮기거나 삭제하지 않는다.

**목표 설계(이후 단계):** 아래는 세션별 checkout의 자동 준비·정리와 이슈 브랜치 수명 주기의 목표이며, 위 기본 읽기 경로의 동작이 아니다.

- 이슈 브랜치마다 git worktree 하나를 둔다. git은 한 브랜치를 두 worktree에서 함께 체크아웃하지 못하므로, 같은 브랜치에서 이어 가는 다음 세션은 새 worktree를 만들지 않고 이 worktree를 다시 쓴다. 한 이슈에서 브랜치에 쓰는 열린 세션은 하나이고 브랜치는 이슈 하나에만 속하므로(P2), 두 세션이 한 worktree에 함께 쓰는 일은 없다. 이슈 브랜치의 worktree는 이슈마다 따로 둔 로컬 저장소에 속하고, 다른 이슈나 분리된 worktree와 저장소를 함께 쓰지 않는다. 그래서 4절 5단계에서 저장소를 새로 만들어도 다른 작업에 닿지 않는다.
- 브랜치에 쓰지 않는 세션(explore, demo tester)에는 엔진이 그 세션만 쓰는 저장소에 분리된(detached) worktree를 만들어 주고 세션이 끝나면 지운다. 그 저장소에는 엔진 전용 저장소에서 `startFrom`까지의 기록만 넣는다. 출발점(`startFrom`)은 이슈의 짝 브랜치의 원격 head이고, 짝 브랜치가 없으면 `baseRef`다. 짝 브랜치가 아직 한 번도 푸시되지 않았는데 브랜치에 쓰는 세션이 열려 있거나 그 마무리(4절 5단계)가 끝나지 않았으면, 새 세션은 그 세션이 끝나고 마무리가 확인될 때까지 `pending`으로 기다린다. 턴이 진행 중인지는 보지 않는다. 기다린 뒤에는 그때의 원격 head에서, 원격 head가 없으면 `baseRef`에서 시작한다. 그래서 리뷰는 언제나 푸시된 변경을 본다.
- worktree는 PR이 병합되거나 닫힐 때 지운다. PR 없이 이슈가 Done이나 Canceled로 가도 지운다. 어느 쪽이든 그 브랜치의 마무리(4절 5단계)가 끝난 뒤에 지운다.
- 브랜치 이름은 프로젝트 설정의 틀을 따르고, 기본은 `cow/<slug>`다. `slug`는 Orchestrator가 이슈의 첫 worker 호출에서 `branchSlug`로 영어 소문자와 `-`만 써서 넘기고, 없으면 엔진이 짧은 무작위 이름을 만든다. 게시판 이슈 키나 제목을 넣지 않는다. 엔진은 브랜치 이름을 이슈에 묶기 전에 경계 검사(P5)를 한다. 걸리면 `worker_call`을 `invalid_input`으로 거부하고 묶지 않으므로, Orchestrator는 다른 `branchSlug`로 다시 부른다. 이슈와 브랜치는 하나씩 짝을 이룬다. 이슈의 다음 호출은 같은 브랜치를 쓰고, 다른 이름을 넘기거나 다른 이슈가 쓰는 이름이면 엔진이 `conflict`로 거부한다(P2).
- 기준 브랜치가 움직여도 작업 브랜치 게시는 막지 않는다. 게시는 병합이 아니며 PR diff는 merge-base 기준이다.
- 실제 병합은 head를 고정한 별도 확인 단계에서 다시 검사한다.
- 고칠 때와 넘길 때는 같은 브랜치에서 이어 간다. 엔진이 앞 세션의 마무리가 끝난 것을 확인한 뒤 `resumeFrom`에 원격 head를 넘기고, Worker는 강제 푸시 없이 그 위에 커밋한다. 그러면 열린 PR이 그대로 갱신된다. 이슈에 올리지 못한 커밋의 ref가 남아 있으면 `unpushedRefs`도 넘긴다(4절 5단계). 다른 모델로 넘겨도(02의 P2) 브랜치, worktree, 이슈와 PR의 연결은 바뀌지 않는다.

## 6. 감시와 한도

먼저 현재 동작을 설명한다. 6.1절부터는 프로젝트 예산의 구현 범위와 이후 설계를 구분한다.

`maxSteps`는 한 번 실행에서 모델이 답한 횟수다. 한 답에서 여러 도구를 불러도 1회로 센다. 새 기본 역할의 한도는 쓰기 Worker 200회, Explore 100회다. 이미 저장된 역할 설정과 시간 한도(`maxRunMinutes`)는 바뀌지 않는다. Coordinator와 Orchestrator의 한 차례 한도는 기본 25회이며 `COW_AGENT_TURN_MAX_STEPS`로 설정한다([환경 변수](09-environment.md)). 이 설정은 Worker 역할에는 적용되지 않는다.

| 상황 | 엔진이 하는 일 |
| --- | --- |
| 지시를 보내고 10초 안에 Worker가 보낸 첫 활동이 없음 | 세션을 응답 없음으로 표시하고 Orchestrator에 알린다 |
| `active` 세션에 30분 동안 활동이 없음 | `stale`로 표시한다. 새 활동이 오면 그 활동으로 상태를 다시 정한다 |
| `maxRunMinutes`나 `maxSteps`를 넘음 | 세션을 멈추고 `error`로 끝낸다. 남은 커밋은 4절 5단계로 검사해 푸시한다 |
| `maxConcurrent`에 닿음 | 새 세션을 `pending`으로 두고, 자리가 나면 시작한다 |
| 공급자가 멈추거나 모델 한도에 닿음 | 모델 커넥터가 오류 종류를 남긴다. Orchestrator가 같은 역할의 `fallbackModels`로 다시 부른다(02의 R8) |
| 예산이 `alertBelow` 아래 | Orchestrator와 사람에게 알린다(닫힌 스레드는 사람에게만 알리고 wake 거절을 기록) |
| 같은 이슈의 같은 호출에서 같은 종류의 실패가 3회 연속 발생 | 같은 호출을 다시 보내지 않고 Orchestrator에게 보류하거나 같은 역할의 다른 허용 모델을 고르라고 알린다 |

현재 주기의 프로젝트 모델 호출이 집계 한도 2,048건을 넘으면 사용량은 부분 집계로 표시하고 잔량과 경고 상태를 확정하지 않는다. 이때 예산 경고도 보내지 않는다.

사용량과 비용은 어댑터의 보고가 아니라 모델 커넥터의 기록(`model.turn`의 토큰과 비용)에서 센다. 잔액은 공급자가 조회 API를 주면 그 값을, 주지 않으면 COW-harness가 센 사용량을 보여 준다(05의 `provider_account`). 역할 예산에는 선택 항목인 `allowance`(주기당 총량)를 사용한다. 총량이 없으면 사용량만 표시하고 남은 양과 알림은 제공하지 않는다. 초기화는 UTC cron을 따르며 비용을 모르는 호출을 따로 센다.

### 6.1 프로젝트 예산과 임계치

**구현됨:** 소유자가 주기·단위·한도를 설정 또는 상향할 수 있다. 기존 설정과 비교하여 충돌 또는 즉시 중단을 일으키는 값을 거절한다. 아래 알림 편집·상향 제안·응답 타이머는 구현 예정이다.

프로젝트 예산은 모든 Coordinator·Orchestrator·Worker 모델 호출을 합산한다. 주기당 양수 한도와 단위(비용 또는 토큰), UTC 초기화 cron을 설정한다. 역할별 `budget.allowance`·`alertBelow`·`resetCron`은 별도로 유지한다. 프로젝트와 역할의 규칙은 각각 해당 단위와 주기로 평가한다. 역할 경고는 먼저 발생해도 프로젝트를 멈추지 않으며, 역할에 별도 제한이 걸렸다고 해서 프로젝트 예산 상향으로 그 제한을 풀지 않는다.

프로젝트 알림 임계치는 사용자가 여러 개 정한다(예: 50%, 80%, 90%). 별도 최대 임계치(예: 98%)는 가장 높은 알림 임계치보다 높고 100% 이하여야 한다. 모델 호출의 사용량이 확정되어 저장될 때마다 판정하고, 복구·설정 변경 때 같은 원장을 다시 읽는다. 확인된 누적 비율이 임계치 이상이면 통과로 본다. 한 번에 여럿을 넘으면 한 알림에 모두 적되, 각 임계치를 기록한다. 프로젝트·주기·임계치별 발송 기록을 원장과 함께 영속화한다. 중복 이벤트, 재시작, 예산 상향으로 인한 비율 하락 뒤 재교차는 같은 주기에서 재발송하지 않는다. 새 주기에만 같은 값을 다시 알릴 수 있다.

알림에는 남은 기간에 필요한 예상량과 예산 상향 제안을 붙인다. 같은 단위와 주기의 최근 확정 사용 속도에 주기 종료까지 남은 시간을 곱한다. 관측치가 부족하거나 집계가 불완전하면 추정 불가로 표시하고 임의의 상향액을 제시하지 않는다. 제안의 새 한도는 확인된 사용량과 예상 추가 사용량의 합계이며, 현재 한도보다 큰 경우에만 현재 한도와 차액을 표시한다. “상향하기”는 해당 프로젝트의 주기당 한도를 제안값으로 한 번만 바꾼다. 프로젝트 설정 변경 권한, 현재 주기와 설정 버전을 확인하고, 이미 적용됐거나 오래된 제안은 다시 적용하지 않는다. 역할별 한도와 임계치는 그대로 둔다.

가장 먼저 답을 기다리게 된 유효 제안의 알림을 저장한 시점부터 한 시간을 센다. 추가 임계치 알림이나 재시작이 타이머를 다시 시작하지 않는다. 최대 임계치에 먼저 닿지 않았다면 그 한 시간 동안은 작업을 계속한다. 답 없이 기한을 넘기면 새 Worker 실행과 새 단계를 막고, 실행 중 작업에는 아래의 보존을 위한 중단 절차를 적용한다. 명시적으로 거절한 제안은 답변으로 기록하되 이를 재개 승인이나 한도 변경으로 보지 않는다. 유효한 제안을 만들지 못한 경우 이 응답 타이머는 시작하지 않으며 확인 가능한 최대 임계치 규칙은 별개로 유지한다. 대기가 시작된 뒤에는 주기 변경이나 상향만으로 자동 재개하지 않는다.

### 6.2 최대 임계치와 보존

**구현됨:** Soft-Stop 임계치에서 새 Worker 실행과 단계를 차단하고 진행 중 작업에 설정된 유예 시간을 준다. 확인된 사용량이 100%에 닿거나 유예가 끝나면 취소를 요청한다. Hard-Stop은 100%에서 유예 없이 취소를 요청한다. 중단 및 보존 상태를 기록하되, 취소 요청만으로 실제 실행이 종료됐다고 보지 않는다. 종료가 확인되지 않은 작업은 보존 확인 없이 보류한다. 예산 설정 변경은 기존 중단과 차단을 그대로 유지한다.

**구현 예정:** 아래 Worker 제어 프롬프트 전송과 사용자의 명시적 재개 흐름.

최대 임계치에 닿으면 상향 응답 기한과 관계없이 프로젝트의 새 Worker 시작과 새 일반 단계를 즉시 차단한다. 기본 모드는 **Soft-Stop**이다. 엔진이 Worker에게 “예산 한도에 닿아 작업을 일시 중단합니다”라는 제어 프롬프트를 보낸다. Worker는 진행 중인 한 단계만 안전하게 마무리하거나 취소하고, 이후 새 도구 호출·일반 모델 호출·외부 게시를 하지 않는다. 현재 작업 위치와 미커밋 변경은 그대로 남긴다. 필요한 제어 프롬프트 전달 자체는 새 일반 단계가 아니며, 모델 사용량이 생기면 예외 없이 원장에 기록한다. 활성 Worker와 Runner가 멈췄다는 확인을 받아야 보존 상태로 전환한다. 제한된 유예 시간에도 확인이 없으면 취소를 요청한다. 중단 여부가 불명확한 작업 공간은 정리하거나 다시 열지 않고 사람에게 알린다.

**Hard-Stop**은 사용자가 명시적으로 선택한 모드다. 최대 임계치에 닿으면 새 프롬프트나 단계 마무리를 기다리지 않고 진행 중 호출과 실행에 즉시 취소를 요청한다. 실행이 실제 종료되기 전에는 멈췄다고 표시하지 않는다. 이미 보낸 외부 요청의 효과를 되돌린다고 보장하지 않는다. 사용량이 확정될 때 임계치를 판정하므로, 임계치 아래에서 시작한 호출 하나가 남은 예산을 넘어 100%를 넘길 수 있다. 여러 호출이 동시에 진행 중이면 각각의 추가 사용량이 합산된다. Hard-Stop의 취소 요청은 이미 발생한 과금을 되돌리지 않는다.

두 모드 모두 **예산으로 멈춤(보존·재개 가능)**이라는 새 비종료 상태를 제안한다. 예산 중단을 요청하면 신규 실행을 막고, 활성 Worker와 Runner의 종료가 확인된 뒤 이 상태로 전환한다. 종료가 불명확하면 중단 요청 중으로 남겨 작업 공간을 다시 열지 않는다. 이 상태에서는 같은 세션 ID, 작업 공간·미커밋 변경·아직 게시하지 않은 커밋, 대화·도구 기록과 체크포인트를 보존한다. 일반 오류 종료처럼 자동 게시하거나 정리하지 않는다. 일반 취소의 `canceled`는 기존대로 종료 상태이며 그 세션은 재개하지 않는다.

프로젝트에서 해당 세션의 재개 권한이 있는 사람이 명시적으로 재개를 선택한 경우에만, 엔진이 현재 프로젝트 예산·해당 역할 제한, 이전 Worker·Runner 실행의 종료, 동일 작업 공간의 소유권·접근 권한과 체크포인트를 다시 확인한 뒤 같은 세션을 이어 간다. 조건에 맞지 않으면 보존 상태로 두고 이유를 표시한다. 결과가 불명확한 실행은 자동으로 다시 보내지 않는다. 주기 변경이나 예산 상향만으로는 재개하지 않는다.

**소유자 확인 필요:** 1시간 무응답 때 안전 마무리·취소도 적용하는지, 명시적 거절 뒤 다음 제안 처리 기준, Soft-Stop 유예 시간과 초과 시 취소 정책, Hard-Stop의 기준점이 별도 최대 임계치인지 100% 한도인지. 추정 불가일 때 별도 무응답 타이머를 둘지, 프로젝트 총량에 Coordinator·Orchestrator도 포함할지, 집계가 불완전하지만 기록된 사용량만으로 최대 임계치를 확실히 넘었을 때 중단할지 확인한다. 구현 전까지는 기존 동작이 바뀌지 않는다.

**소유자 결정 필요: 진행 중 호출의 초과를 어떻게 제한할지.** 추천은 호출 시작 전에 커넥터가 출력 상한을 보장하고 비용 또는 토큰을 추정할 수 있을 때, 남은 예산에서 입력 예상량과 이미 시작한 호출에 배정한 여유분을 빼고 최대 출력 토큰을 낮추는 것이다. 입력 비용만으로 남은 예산을 넘기거나 커넥터가 이 상한을 지원하지 않으면, 허용한 진행 중 호출만큼 초과할 수 있음을 화면에 표시한다. 한 호출만 진행 중이면 한 호출분, 여러 호출이면 그 합계가 될 수 있다. 확정된 초과분은 원장에 별도로 표시하고, 확정할 수 없는 비용은 미상으로 남긴다. 대안은 상한을 증명할 수 없는 신규 호출을 보내지 않는 방식이다. 이 경우 초과 위험은 줄지만 정상 작업도 더 일찍 멈출 수 있다.

**초기 저장 범위:** 프로젝트 설정의 선택 필드 `budget`은 `unit`(`usd` 또는 `tokens`), 양수 `allowance`,
UTC `resetCron`, `alertPercents`, `maxPercent`, `mode`를 검증한다. 임시 기본값은 Soft-Stop 98%, 유예 5분이며
Hard-Stop은 100%에서 기록한다. 세 계층의 기존 `model.turn` 원장에서 알려진 사용량만 합쳐 해당 커밋에서 중단 요청을 남긴다.
`GET /api/projects/:projectId/budget`은 소유자에게만 `no-store`로 현재 집계와 최초 요청 근거를 돌려준다.
`stop_requested`는 요청의 기록이지 Worker가 정지했다는 뜻이 아니다. 전송, 실행 중단, 재개는 이 단계에서 연결하지 않는다.

### 6.3 구현 분리 제안

1. 저장·정책: 새 DB 마이그레이션으로 프로젝트 설정, 주기별 누적 원장, 중복 방지 기록, 제안 버전·만료, 보존 상태를 기록한다. 부분 집계·비용 미상 처리와 재시작을 테스트한다.
2. 실행 제어: 엔진·Worker 루프와 Runner의 보존·취소·재개를 연결한다. 프로토콜에는 제안·응답·상태·알림에 필요한 필드와 이벤트를 별도로 설계하고 버전 호환성을 검토한다.
3. 웹 설정·알림: 설정 권한, 알림 및 제안의 한 번 적용, 응답 기한과 중단·보존 표시, 명시적 재개를 연결해 전체 흐름을 검증한다.

## 7. 보안

- 저장소 호스트 토큰과 모델 키는 엔진에만 있다. 러너에는 둘 다 넘기지 않는다.
- 러너는 엔진의 정책 검사를 거친 도구 호출만 실행하고, 작업 공간 밖의 경로는 받지 않는다.
- 엔진은 Worker가 쓸 수 있는 worktree에서 바로 푸시하지 않는다. 커밋을 엔진만 쓰는 저장소(`data` 볼륨)로 가져와 거기서 푸시한다. 그래서 Worker가 바꾼 git 설정, 원격 주소, 훅이 엔진의 푸시에 끼어들지 못한다.
- 푸시 주소는 프로젝트 설정의 저장소 주소에서만 온다. 토큰은 그 호스트에만 쓰는 자격 증명으로 푸시 명령 하나에만 넘긴다. 가져오기와 푸시는 훅을 끈 채 돌린다(`core.hooksPath`를 비우고 `--no-verify`).
- 저장소 주소는 `https`나 `ssh`만 받고, 푸시할 때 리디렉션을 따라가지 않는다(`http.followRedirects=false`). 그래서 토큰이 평문 연결이나 다른 호스트로 가지 않는다.
- 러너의 네트워크는 기본으로 닫는다. 의존성 설치(`setup`)와 demo tester처럼 더 열어야 하면 프로젝트 설정에서 연다. search의 웹 검색은 엔진이 공급자 API로 부르고 결과만 넘긴다. 검색 결과와 페이지 내용은 `external`이다(02의 R12).
- Worker의 셸과 git은 작업 공간 저장소의 기록 전체(reflog, 닿지 않는 객체 포함)를 읽을 수 있다고 본다. 그래서 거부한 커밋이 생기면 저장소를 새로 만들고(4절 5단계), 브랜치에 쓰지 않는 세션에는 푸시된 기록만 든 저장소를 준다(5절).
- Worker 문맥에는 Coordinator와 사람의 대화 원본을 넣지 않는다(P10).
- Worker 결과는 비밀값 검사를 거친 뒤에 게시판과 이벤트 기록에 들어간다(P6).

- 엔진은 프로젝트에 설정한 `repo`와 `repoUrl`에 맞는 브랜치만 푸시한다. URL에는 자격 증명을 넣지 않는다. 세션별로 격리한 검사 저장소에 번들을 가져오며, 검사를 통과한 커밋에서 도달할 수 있는 객체만 복구 저장소에 옮긴다. 번들·개별 파일·커밋 수가 검사 한도를 넘으면 검증을 생략하지 않고 푸시를 중단한다.
- 푸시 결과를 확인하지 못하면 같은 브랜치의 원격 head를 먼저 다시 읽는다. 결정 카드나 PR 열기처럼 일반적으로 효과를 되돌릴 수 없는 호스트 호출은 보내기 전에 기록한다. 호출 뒤 응답이 없으면 같은 요청을 자동 재전송하지 않는다. 사람이 해당 호스트의 상태를 대조해야 한다.

## 8. 다음 버전: 바깥 에이전트 연결

처음 버전에서는 만들지 않는다. Claude Code, Codex 같은 바깥 에이전트를 선택 기능으로 붙일 때 이 절을 따른다. 바깥 에이전트도 2절의 인터페이스 뒤에 붙고 역할 하나를 맡는다. 역할 설정에 연결 방식(`connection`: `process`, `remote`, `manual`)과 그 방식의 설정(아래)을 더한다. 브랜치에 쓰는 바깥 에이전트도 이슈의 짝 브랜치만 쓴다(P3).

### 8.1 프로세스 (Agent Client Protocol)

하네스가 에이전트를 하위 프로세스로 띄우고 ACP 클라이언트로 말한다. Claude Code(`claude-agent-acp` 어댑터), Codex(`codex-acp` 어댑터), Gemini CLI(`gemini --acp`), OpenCode처럼 ACP를 지원하는 에이전트가 설정만으로 붙는다.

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

실행 순서는 4절과 같고 2~4단계만 다르다.

1. 4절 1단계와 같다.
2. 에이전트를 띄우고 `initialize`, `session/new`(작업 디렉터리는 worktree)를 보낸다.
3. `session/prompt`로 `context`와 `directive`를 보낸다. 끝에는 `WorkerResult` 형식으로 답하라는 요청과, 커밋은 하되 푸시는 하지 말라는 규칙이 붙는다. 10초 첫 활동 감시는 이 요청을 보낸 때부터 재고, 에이전트가 보낸 `session/update`만 센다. 러너나 엔진이 만든 활동은 세지 않는다.
4. 에이전트는 자기 도구를 쓰고, 엔진은 `session/request_permission`을 정책으로 허락하거나 막는다(아래 표).
5. 턴이 끝나면 4절 5단계의 마무리를 그대로 한다.

브랜치에 쓰지 않는 세션은 4절과 같이 분리된 worktree를 받고, 3단계에 커밋 규칙 대신 파일을 바꾸지 말라는 규칙이 붙으며, 5단계를 하지 않는다.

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

- 프로세스 에이전트 환경에는 그 에이전트의 모델 인증만 넘긴다(`envAllow`). 저장소 호스트 토큰은 넘기지 않는다.
- 에이전트와 그 ACP 어댑터는 엔진의 의존성에 넣지 않는다. 각자 자기 라이선스를 따르는 별도 프로그램이고, `runner` 이미지에 설치한다. 예를 들어 Claude Code와 Claude Agent SDK는 Anthropic의 이용 약관을 따르므로, 이미지를 배포하기 전에 재배포 조건을 확인하고, 필요하면 사용자가 처음 실행할 때 설치하게 한다.

### 8.2 원격 에이전트

에이전트가 자기 인프라에서 돌고, 게시판과는 웹훅과 API로 말한다. Linear의 에이전트 모델과 같은 모양이다.

```ts
interface RemoteConfig {
  webhookUrl: string;            // 세션 이벤트를 받을 주소
  signingSecretRef: string;      // 웹훅 서명 비밀값의 이름(값은 비밀 저장소에)
  repoAccess: "engine" | "self";  // 브랜치에 쓰는 세션에만 쓴다. engine(기본): 커밋을 올리면 엔진이 검사 뒤 푸시. self: 에이전트가 자기 권한으로 푸시
}
```

- 게시판은 `session.created`, `session.prompted`, `session.canceled`를 HMAC 서명과 함께 보낸다. 받는 쪽은 5초 안에 응답하고, 10초 안에 첫 활동을 보내야 한다.
- 에이전트는 프로젝트 하나에만 쓸 수 있는 토큰으로 `POST /api/sessions/:id/activities`를 부른다. 마지막 `response`에 `WorkerResult`를 담는다.
- 아래 번들, `patch`, 푸시 흐름은 브랜치에 쓰는 세션에만 해당한다. 브랜치에 쓰지 않는 원격 세션은 번들도 `patch`도 올리지 않고 `summary`, `checks`, `risks`, `questions`만 돌려준다. 엔진은 그 세션에 대해 커밋하지도 푸시하지도 않는다.
- 브랜치에 쓰는 세션에서 `repoAccess`가 `engine`이면 에이전트는 커밋을 git bundle로 만들어 첨부로 올리고 `WorkerResult.patch`에 적는다. 엔진은 그 커밋을 내장 루프와 같이 엔진 전용 저장소에서 검사한 뒤 푸시한다(4절 5단계). 기본값이다.
- `self`는 자기 권한으로만 푸시할 수 있는 에이전트를 위한 것이다. 이때 브랜치 이름, 커밋 메시지, 커밋 내용은 경계 검사(P5)와 비밀값 검사(P6)보다 먼저 저장소 호스트에 닿는다. 두 검사가 푸시 뒤에 돌므로, `self`는 프로젝트 설정에서 이 위험을 받아들인다고 적어야 켜진다. 저장소 호스트가 푸시 단계에서 막는 기능(브랜치 이름·커밋 메시지 규칙, 비밀값 푸시 차단)을 제공하면 함께 켠다.
- `self`로 올라온 브랜치는 Orchestrator가 `repo_branch_verify`로 확인한다. 이슈의 짝 브랜치가 아니거나 범위, 경계 검사를 통과하지 못한 브랜치로는 PR을 열지 않고, 그 브랜치를 지울지는 결정 카드로 묻는다(P1).

### 8.3 수동 중계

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

Verification-limit rejection deliberately discards unverified artifacts after recording the rejection; it does not publish or retain a ref that could not be safely verified.

The initial publication checks the issue branch ref only; a move of the configured base between verification and the first issue-branch push is not fenced.

Preserved work is listed on its issue. A project owner may discard the exact local commit through a decision card; the workspace must belong to its finalized session and the Git deletion compares the pinned SHA. No remote branch is affected.
An interrupted discard retries from the durable decision receipt. If the recorded commit or workspace changes, cleanup is refused rather than targeting a replacement.
