# 게시판과 Slack으로 연결하는 외부 Worker

이 문서는 구현 제안이다. 외부 Worker는 승인된 코딩·문서 작업을 자기 VM에서 수행하고 게시판에 결과를 반환한다. 내장 Worker와 같은 이슈, 범위, 완료 조건을 제공하되 외부 서비스는 COW 러너나 프로젝트 소유자의 권한을 얻지 않는다. 자동 병합, 추가 에이전트 위임, 운영 배포는 범위 밖이다.

## 1. 현재 상태와 공식 사례

내장 Worker의 요청에는 세션·이슈·Worker·역할, 선택된 모델과 effort, 지시문, 작업 브랜치와 기준 ref가 들어간다. 이어 하기 SHA, 미발행 ref, 읽기 전용 체크아웃 브랜치는 가능한 경우에만 붙는다. 모델은 이슈 제목·상태와 필요 시 설명, 경로·검사 프로필·금지·보고 항목, 지시문의 출처, 제한된 댓글·검증된 체크포인트, 역할 규칙과 저장소 문맥을 받는다. 단순 링크나 제목만으로는 같은 계약이 아니다. 반환은 `done`, `needs_input`, `failed` 중 하나이며, 요약·검사·위험·질문을 나눈다. 내장 Worker의 실제 브랜치·파일·커밋은 자체 서술이 아니라 엔진의 확인 결과가 우선한다. MCP 전용 읽기 토큰이 없으면 MCP 경로는 기본 꺼짐이고, 켜도 기존 도구는 게시판 읽기에 한정된다. 외부 쓰기 권한을 이 토큰에 얹지 않는다.

- [Linear 에이전트 등록](https://linear.app/developers/agents)과 [세션 상호작용](https://linear.app/developers/agent-interaction)은 사람의 담당 책임과 앱의 위임을 구분한다. 멘션·위임·후속 프롬프트가 세션 이벤트가 되고 앱은 진행, 질문, 응답을 활동으로 남긴다. COW도 사람이 책임을 유지하고 작업 신호는 원 요청에 연결한다.
- [Slack Events API](https://docs.slack.dev/apis/events-api/)의 이벤트 수신은 빠른 응답과 재배달을 전제로 한다. [app_mention](https://docs.slack.dev/reference/events/app_mention/)만 통제된 채널에서 받으며, [서명 검증](https://docs.slack.dev/authentication/verifying-requests-from-slack/)으로 파싱 전 원문, 서명, 타임스탬프를 먼저 검증한다. Slack은 호출 벨이지 지시·승인·작업 증거의 원장이 아니다.
- [GitHub Copilot 클라우드 에이전트 API](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api)는 대상 저장소·base branch·별도 지시·모델을 선택해 호스팅 작업을 맡기는 사례다. 특정 서비스가 PR 생성 없이 지정 브랜치·SHA에서 실행 가능하다는 뜻은 아니다. 제약을 못 지키는 서비스에는 작업을 넘기지 않는다.

## 2. 요청부터 결과까지

1. 프로젝트 소유자가 외부 Worker의 실체, 승인 저장소와 채널, 허용 역할·경로·작업 종류, 네트워크와 자료 반출 범위를 등록한다. 특정 배정은 권한 있는 사람의 승인을 요구하는 것이 기본이다. 그 스레드의 Orchestrator만 요청을 만들며, 입력이나 댓글에 담긴 링크·문구만으로 수신자를 결정하지 않는다.
2. COW가 이슈 아래 불변 요청 버전을 저장하고, 멱등 키와 실행 세대로 예약한다. 쓰기 역할은 내장·외부를 합쳐 같은 이슈에 활성 쓰기 세션 하나만 허용한다. 기준 ref를 SHA로 확인하고 허용된 브랜치를 짝지은 뒤 스냅샷을 승인한다. 경로·금지·검사·결과 계약을 기계적으로 검사한다. 수정 요청에는 새 버전과 승인이 필요하다.
3. COW는 Slack의 등록된 채널에 승인된 앱 멘션과 불투명한 게시판 요청 링크만 보낸다. 링크에 토큰·저장소 내용·본문·SHA를 넣지 않는다. 외부 앱은 별도로 인증해 **그 요청 하나**의 정제된 문맥을 조회하고 접수 영수증을 게시판에 쓰며, 자기 작업 공간에서 일한다. 모델·effort가 제약을 충족하지 않거나 정확한 체크아웃을 보장할 수 없으면 시작 전에 거절한다.
4. 질문은 게시판에 구조화해 올리고 Slack에는 요청/질문 링크만 보낸다. 세션을 입력 대기로 바꾸고, 답변은 이미 권한 있는 사람의 게시판 답을 동일 버전 세션에 한 번 전달한다. Slack 답변이나 외부 본문으로 범위 확대, 권한 부여 또는 재실행을 하지 않는다.
5. 완료 때 정규화된 WorkerResult와 **별도의 검증 증거 주장**을 게시판에 올린다. 외부가 주장한 head·트리·검사 결과는 검증 전에는 사용자나 Orchestrator에게 완료 사실로 전달하지 않는다. Slack 수신 여부와 무관하게 게시판 수신 행을 한 번 확인할 수 있어야 한다.

## 3. 요청 예시

아래 값은 모두 합성이다. 실제 이메일·채널·사용자 식별자, 비밀값, 원문 대화는 들어가지 않는다. optional 항목의 `null`과 빈 배열은 이 작업에 해당 정보가 없음을 뜻한다. 이 형식은 제안이며 현재 Worker wire schema가 아니다.

```json
{
  "version": 1,
  "requestId": "request_example",
  "idempotencyKey": "dispatch_example",
  "generation": 1,
  "projectId": "project_example",
  "threadId": "thread_example",
  "sessionId": "session_example",
  "workerId": "worker_example",
  "issue": {
    "id": "issue_example",
    "key": "EXAMPLE-1",
    "status": "in_progress",
    "title": "Adjust filter label",
    "description": "Change the permitted label and its test only."
  },
  "role": "worker",
  "model": "approved-model-example",
  "effort": "medium",
  "reason": "Approved isolated change.",
  "directive": {
    "source": "approved_issue",
    "sourceRef": "approval_example",
    "text": "Rename the filter label without modifying behavior."
  },
  "roleRules": ["Work only on authorized scope", "No further delegation"],
  "workspace": {
    "repo": "example.invalid/demo/label",
    "baseRef": "main",
    "baseSha": "1111111111111111111111111111111111111111",
    "branchSlug": "filter-label",
    "branch": "work/filter-label",
    "resumeFrom": null,
    "unpushedRefs": [],
    "readBranch": null
  },
  "references": {
    "approvedCommentExcerpts": [],
    "verifiedCheckpointAliases": []
  },
  "spec": {
    "allowedPaths": ["src/filter-label.ts", "tests/filter-label.test.ts"],
    "avoidPaths": ["deploy/", "secrets/"],
    "doNot": ["force push", "merge", "open a PR", "change dependencies"],
    "checkProfile": "label-unit",
    "acceptance": ["Behavior unchanged", "Label unit test passes"],
    "reportItems": ["Summary", "Commit SHA", "Tree SHA", "Checks and exit codes", "Clean working tree"]
  },
  "resultContract": {
    "statuses": ["done", "needs_input", "failed"],
    "fields": ["summary", "checks", "risks", "questions"],
    "evidence": ["branch", "commitSha", "treeSha", "changedPaths", "workingTreeClean"]
  }
}
```

내부 지시문 비교용 fingerprint나 이미 저장한 초기 활동 플래그는 새 요청 봉투의 버전·멱등 키와 저장 시점으로 엔진 내부에서 다룬다. 외부에는 보내지 않는다. 이어 하기 정보와 참고 댓글은 승인된, 가린 자료가 있을 때만 제한적으로 제공한다.

## 4. 범위, 장애와 검증

- **읽기·쓰기:** 전용 HTTPS 세션 API를 만든다. 테스트한 프로젝트/이슈/요청 버전 하나의 읽기와 본인 접수·질문·결과 추가만 권한을 준다. 입력 검증을 통과한 추가 기록만 가능하고 다른 댓글 수정·목록 열람·설정·병합·위임은 금지한다. 수명이 짧고 세대에 묶인 권한을 별도로 발급·철회한다. 접근 범위를 벗어나면 존재 여부도 노출하지 않는다. 서명·발급 키, 앱 토큰 및 Webhook 비밀값은 신뢰 실행 환경의 환경 변수에만 둔다. DB는 연결 식별자, 범위, 만료·폐기 상태와 영수증만 기록하고 토큰 원문을 남기지 않는다.
- **이벤트:** 등록된 workspace·채널·상대 앱 식별자와 요청/스레드 결합을 대조한다. 내보낸 이벤트와 자기 앱의 이벤트를 다시 일로 만들지 않는다. 같은 이벤트 ID와 실행 세대/결과 버전은 한 번만 반영한다. 서명은 발신 채널을 검증할 뿐 작업 결과나 승인으로 신뢰하지 않는다. 파싱 전 크기·빈도를 제한하고 HTTP 수락과 워크플로 실행은 분리한다. 전송 권한에 영향을 주는 Slack 메시지 바깥의 링크 이동이나 지시는 따르지 않는다.
- **정보 최소화:** Slack에는 링크와 신호 종류만, 게시판으로도 승인된 최소 문맥만 내보낸다. 모델 원문 대화·개인정보·인증·키·비밀값은 가림 후에도 안전한 발췌의 반출이 보장되지 않으면 거부한다. 외부 로그/파일/도구 결과는 신뢰하지 않는 데이터로 취급하며 이를 Orchestrator의 새 지시나 실행할 명령으로 해석하지 않는다. 등록된 저장소 이외 주소를 결과로 받아 자동으로 접근하지 않는다.
- **대기·중단:** 접수 지연, 사용자 입력 대기, 실행 제한, 상태 불명, 검증 실패를 구분한다. 예시 초기값은 접수 10분, 활동 없음 30분 경고다. 응답 확인 없이 같은 작업을 새 VM으로 자동 재발행하지 않는다. 운영자가 확인할 동안 세션과 브랜치를 보존한다. 중단 경로와 성공 경로에 같은 예약 해제 규칙을 적용한다. 중단 요청을 받았거나 세션이 `done`을 보고했어도, 세션의 쓰기 권한을 회수하고 예약된 브랜치의 현재 head를 확인할 때까지 예약을 유지한다. 외부 Worker에게 브랜치 쓰기 권한을 발급하지 않은 경우에는 그 사실을 확인한다. 회수나 head 확인이 끝나지 않으면 범위를 잠그고 사람에게 넘긴다.
- **쓰기 파일럿 게시:** 기본은 엔진 게시다. 외부 Worker는 예약 브랜치에 직접 푸시하지 않고 패치나 git bundle을 COW에 제출한다. 엔진은 제출물에 경계 검사(P5)와 비밀값 검사(P6)를 수행하고, 둘 다 통과한 뒤에만 승인된 예약 브랜치에 푸시한다. 작업 승인이나 브랜치 승인만으로 푸시 전 검사를 건너뛸 권한은 생기지 않는다.
- **직접 푸시 예외:** 외부 Worker의 자체 자격 증명으로 직접 푸시하는 방식(`repoAccess: 'self'`)은 기본으로 꺼 둔다. [Worker 어댑터 8.2절](04-worker-adapter.md)의 명시적 프로젝트 위험 수용이 있을 때만 켤 수 있다([아키텍처 R4](02-architecture.md)). 이 경우 P5와 P6은 푸시 뒤에 수행하므로 이미 저장소 호스트에 도달한 푸시를 막을 수 없다. 검사에 걸리거나 결과가 가려졌으면 해당 결과를 차단하고 민감한 내용을 노출하지 않은 채 사람에게 알리며, 그 브랜치를 후속 작업이나 병합에 사용하지 않는다.
- **결과:** 등록된 저장소에서 고정 base를 읽기 전용 조회한다. 제출물에서 확인한 후보 SHA 또는 직접 푸시의 경우 저장소에서 조회한 제출 SHA가 예약 브랜치 및 동일 세대에 대응하는지, 트리·실제 diff와 경로 허용 범위, 예상하지 못한 병합/다른 브랜치 반영 여부를 확인한다. 검증은 확인한 정확한 브랜치 head SHA 하나에만 유효하다. 예약 브랜치의 현재 head가 검증한 SHA와 다르면 결과를 낡은 것으로 표시하고 현재 head를 다시 검증한다. 검증한 SHA가 현재 head의 조상이라는 사실만으로는 새 head가 검증됐다고 보지 않는다. 외부 검사 주장은 출처가 표시된 참고 기록일 뿐이다. 자동 검증이 필요하면 별도 승인된 검사 프로필을 격리된 환경에서 동일 SHA에 실행하고, 증거가 없으면 검증 미확인으로 표시한다. 외부 VM의 작업 트리 청결이나 비밀값 부재는 독립 증명이 없으면 확인 불가로 표시한다. 해시 일치는 내용 안전성·기능 통과를 의미하지 않는다. 위험·가림·불일치는 사람이 확인하며 자동 게시나 병합으로 넘어가지 않는다.
- **비용:** 실행 공급자·경과 시간·작업 수와 검증된 공급자 영수증만 분리 기록한다. 토큰·비용이 관측되지 않으면 0으로 간주하지 않고 미상 표시한다. 공개된 통합 사용량에서 미상 건을 빼고 표시를 숨기지 않는다. 초기 자동 배정은 끄고, 프로젝트 별 승인 횟수·최대 외부 작업 수와 예상 지출 제한을 권한다.

## 5. 소유자 결정 필요

| 결정 | 추천 |
| --- | --- |
| 승인·수신 범위 | 프로젝트별 외부 앱 하나와 승인된 저장소·전용 채널만, 건별 사람 승인. 초기에는 자동 승격·위임 없음. |
| 외부 게시판 권한 | 읽기 MCP는 그대로 두고 전용 단기 세션 권한과 요청별 기록 추가로 분리. 읽기 전용 파일럿부터. |
| 시크릿과 데이터 | 환경 변수로만 주입, Slack 링크만, 게시판에는 가린 정제 문맥만. 외부로 내보낼 수 없으면 내장 Worker 사용. |
| 만료·중복·질문 | 10분 접수 대기와 30분 무활동 경고. 멱등·세대 확인, 답변 대기는 보존, 불명확한 작업은 자동 재실행하지 않음. |
| 브랜치와 외부 쓰기 | 프로젝트가 승인한 정확한 대상 브랜치로만 한 번 예약. 읽기 전용 우선, 게시 금지 역할에 쓰기 자격을 주지 않음. |
| 쓰기 파일럿 게시 방식 | 엔진 게시만(추천) / 직접 푸시도 별도 프로젝트 위험 수용이 있을 때만 허용. |
| 결과 근거 | 게시판에는 주장/검증을 분리하고 권한 있는 검증자가 기준 SHA·트리·경로·검사를 확인. PR·병합은 기존 사람 제어. |
| 외부 비용 | 보이지 않는 사용량을 미상으로 유지하고 초기에는 사람이 지출 한도와 작업별 승인으로 통제. |

## 6. 구현 분리

1. 요청 스키마, 승인, 최소 권한 API와 저장, 내장·외부에서 공유하는 단일 쓰기 예약, 읽기 전용 등재 흐름.
2. Slack 전송·수신, 인증·중복 억제·실행 세대·타임아웃, 질문·중단과 안전한 재시작. 합성 이벤트와 실패 검증으로만 시험.
3. 증거 검증, 범위/트리 보존, 승인된 쓰기 파일럿, 대기·비용 미상과 검증 상태 화면, 감사 대조. 기존 승인과 자동 병합 금지는 유지.

향후 아키텍처의 역할·권한 경계, Worker 어댑터의 시작/결과/브랜치 예약, 게시판의 세션 활동·엔드포인트·상태, 프로토콜의 요청과 증거, 환경 설정의 토큰·Webhook 문단을 갱신한다. 이번에는 바꾸지 않는다.
