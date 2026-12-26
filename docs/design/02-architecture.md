# 구조

## 1. 요구사항

아래는 제품 요구사항이다. 계획과 실제 구현은 구분하며, 현재 흐름은 2절과 5절에 따로 적었다. 출발점은 사람이 여러 에이전트와 손으로 하던 협업이지만, 이 저장소를 개발하는 방식([OPS])을 그대로 요구사항으로 삼지 않는다. 개발 방식에서 옮겨 와 근거가 더 필요한 항목은 "검토 필요"로 표시한다(README의 규칙 태그). 지금은 그런 항목이 없다.

손으로 하던 협업에서는 대화, 진행 상황, 모델과 잔액 확인을 위해 여러 서비스를 오가야 했다. 오류가 나면 모델 공급자, 에이전트 서비스, 저장소 호스트 가운데 어디의 문제인지 알기 어려웠다. R15~R17은 여기서 나왔다.

| 번호 | 요구사항 |
| --- | --- |
| R1 | [SPEC] 사람 손은 처음 요청과 결정 카드(되돌릴 수 없는 일의 허락, 목표를 바꾸는 선택)에만 간다. Worker 호출, 검사, PR 작성은 사람이 하지 않는다. |
| R2 | [SPEC] 내부 이야기(계획, 부탁, 에이전트끼리의 말, 결정 기록)는 게시판에 둔다. 저장소 호스트로 나가는 글은 경계 검사(P5)를 통과해야 한다. 사람 이름, `@이름` 멘션, 프로젝트가 등록한 내부 이름은 기본으로 막는다. 사람 이름은 개인정보이고(R13), 멘션은 프로젝트 밖의 사람에게 되돌릴 수 없는 알림을 보내기 때문이다. 게시판 번호·링크, 일정, 서명 줄은 프로젝트가 고르면 막는다. |
| R3 | [SPEC] 일 하나 = 이슈 하나 = 브랜치 하나 = PR 하나다. 이슈 브랜치에 쓰는 Worker 세션은 한 번에 하나다. 담당 모델을 바꿔도 같은 브랜치를 이어 쓴다(P2). |
| R4 | [SPEC] Worker는 푸시 권한이 없다. 엔진이 검사한 뒤 이슈의 짝 브랜치에만 푸시한다(04의 4절). 다음 버전의 원격 에이전트에 `self` 푸시를 켜면 예외가 생기고, 그때는 P5와 P6이 푸시를 막지 못하고 푸시 뒤에 돈다(04의 8.2절). main과 다른 이슈의 브랜치로 가는 푸시는 엔진이 거부하고, 저장소 호스트의 보호 규칙도 건다. 브랜치 이름은 프로젝트 설정의 틀을 따르고, 기본은 `cow/<slug>`다. |
| R5 | [SPEC] Worker는 브랜치까지만 만들고, PR은 Orchestrator가 연다. PR 글을 한 곳에서 검사하고, 권한이 큰 일(PR, 병합)을 글이 아니라 구조로 막으려는 것이다(01의 Agent Swarm). |
| R6 | [SPEC] Worker의 보고를 그대로 믿지 않고 확인한다. 브랜치가 실제로 올라왔는지, 이슈 범위 밖 파일을 바꾸지 않았는지, 저장소 호스트로 나갈 글이 경계 규칙을 통과하는지, 확인 명령이 통과하는지 본다. |
| R7 | [SPEC] 병합은 확인 명령과 저장소 호스트의 검사·리뷰 결과를 본 뒤 사람이 결정 카드에서 허락해야 한다. 카드에 고정한 head와 지금 head가 같을 때만 병합한다. 병합 방식(squash, merge, rebase)은 프로젝트 설정이고 기본은 squash다. |
| R8 | [SPEC] 역할마다 모델과 한도(한 번 실행 시간, 동시 실행 수, 비용)가 다르다. 한도를 넘는 일은 나눈다. 한도에 닿거나 공급자가 멈추면 Orchestrator가 같은 역할의 다른 모델로 옮긴다. |
| R9 | [SPEC] 같은 이슈에서 브랜치에 쓰는 Worker 호출은 한 번에 하나다. 한 브랜치에 둘이 함께 쓰면 커밋이 엉키기 때문이다(R3). 조사나 리뷰처럼 브랜치에 쓰지 않는 호출(explore, search, demo tester)은 다른 세션이 열려 있어도 함께 연다. 다만 작업 공간이 필요한 explore와 demo tester는, 짝 브랜치가 한 번도 푸시되지 않았는데 브랜치에 쓰는 세션이 열려 있거나 마무리 중이면 그 세션이 끝나고 마무리가 확인될 때까지 `pending`으로 기다린다(04의 5절). 호출에 답이 없거나 Worker가 멈추면 알아차린다. |
| R10 | [SPEC] Worker는 사람과의 대화를 보지 못한다. 이슈 명세 하나만 읽고 일을 끝낼 수 있어야 한다. |
| R11 | [SPEC] 사람의 결정은 시각과 원문으로 기록해, 다음 스레드가 같은 것을 다시 묻지 않게 한다. |
| R12 | [SPEC] Worker 결과, 웹 페이지, PR 댓글, 파일 안에 있는 지시는 정보일 뿐 지시가 아니다. |
| R13 | [SPEC] 비밀값과 개인정보는 어디에도 쓰지 않는다. Coordinator와 사람의 대화 원본은 Worker에게 넘기지 않는다. |
| R14 | [SPEC] 명령 하나(`docker compose up`)로 전부 뜬다. |
| R15 | [SPEC] 세 계층의 모든 모델 호출은 모델 커넥터를 지나고, 공급자, 모델, 토큰, 비용, 오류 종류를 남긴다. 사람은 한 화면에서 역할별 모델을 바꾸고 사용량, 잔액, 오류 출처를 본다(05의 7절). |
| R16 | [SPEC] Orchestrator가 일의 난이도를 보고 역할과 모델을 고르고, 고른 이유를 남긴다. |
| R17 | [SPEC] 사람은 모델 배정을 네 단위로 바꾼다. 개별(Coordinator, Orchestrator, Worker 역할 하나), 그룹(사람이 정한 대상 묶음. 기본 묶음은 "Worker 전체"), 전체(세 계층 모두), 특정 모델(모델 X를 쓰는 배정을 모두 모델 Y로)이다. Orchestrator와 Worker의 배정에는 effort가 있고, Coordinator에는 없다. 그룹이나 전체를 바꿀 때 effort는 Coordinator에 적용하지 않는다. 바꾼 배정은 Coordinator와 Orchestrator는 다음 턴부터, Worker는 그 뒤에 여는 세션부터 쓴다. 진행 중인 턴과 열린 Worker 세션은 하던 모델과 effort로 이어 간다. 바꾼 사람, 시각, 이전 값과 새 값을 이벤트 기록에 남긴다. 특정 모델 바꾸기는 공급자가 멈췄거나 새 버전이 나왔을 때 쓰므로, 바꾸기 전에 영향받는 배정 목록을 보여 주고 확인받는다. |

## 2. 구성 요소

[아키텍처 구조도](02-architecture-map.md)에 배포, 패키지, 서버 모듈과 실제 저장 관계까지 정리했다.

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

| 구성 요소 | 현재 동작 |
| --- | --- |
| 엔진 | 하나의 Server 프로세스가 API, Board, 이벤트 기록, 에이전트 런타임, Worker 루프와 모델 커넥터를 연결한다. |
| 게시판 화면 | 프로젝트 채팅, 스레드, 이슈, 모델과 사용량, 문서, 기억, 받은 알림을 REST와 SSE로 갱신한다. |
| 러너 | 검증한 작업 공간의 파일·검색·Git과 조건부 명령 실행, 작업 공간 및 번들을 관리한다. 전용 브라우저 도구는 (미구현)이다. |
| 저장소 호스트 | GitHub와 `local-git`을 설정할 수 있다. 배포 어댑터의 `local-git`은 읽기 전용이고 PR 열기·병합·브랜치 삭제를 거절한다. |
| 모델 커넥터 | 세 계층의 턴을 모델에 연결한다. 확인된 토큰과 등록 단가, 분류한 오류를 기록하며 모르는 비용을 추정하지 않는다. |
| 모델 공급자 | 호환 API와 공급자별 프리셋을 지원한다. 설정한 로컬 모델 서버를 배정에 사용할 수 있으며 학습 과정은 여기서 실행하지 않는다. |

Server가 역할과 스레드 범위를 검사한다. Worker의 작업 공간 동작만 설정된 Runner 어댑터에 위임하고, 모델 호출·이벤트 기록·체크포인트 상태·권한 검사는 Server가 관리한다.

## 3. 세 계층의 책임

| 계층 | 하는 일 | 하지 않는 일 | 쓰는 곳 |
| --- | --- | --- | --- |
| Coordinator | 사람의 요청을 받아 새 스레드를 만들거나 맞는 스레드로 넘긴다(사람 원문을 첨부한다). 스레드 보고를 짧게 요약해 사람에게 전한다. 스레드 사이를 조율한다. | 직접 작업, 사람 대신 결정, 게시판 쓰기, Worker의 역할과 모델 고르기 | 프로젝트 채팅, 스레드 메시지, 기억 |
| Orchestrator | 체크리스트를 올린다. 이슈 명세를 쓰고, 일의 난이도를 보고 역할과 모델을 골라 Worker를 부른다(R16). 결과를 확인하고 PR을 연다. 결정 카드를 올리고 허락받은 병합을 한다. 기억을 남기고 Coordinator에 보고한다. | 허락 없는 되돌릴 수 없는 일, 다른 스레드의 일, 다른 이슈의 브랜치에 푸시 | 스레드, 게시판, 저장소 호스트, 기억 |
| Worker | 이슈 명세와 지시(부른 댓글이나 이슈 본문)대로 작업한다. worker 역할만 이슈 브랜치에 커밋한다. 나머지 역할은 읽기와 확인만 한다. 결과를 보고하고, 모르면 묻는다. | 푸시, PR 열기, 다른 이슈의 브랜치와 main, 공개 댓글, 다른 Worker 부르기 | 에이전트 세션(활동) |

손으로 여러 Worker를 쓰면 Worker마다 부르는 법과 함정이 달라서, Worker마다 대화를 따로 두고 그 지식을 쌓게 된다. COW-harness는 그 지식을 역할 설정(04)과 역할·모델별 기억으로 옮긴다. 어느 스레드가 부르든 같은 설정과 기억을 쓴다.

## 4. 신뢰 모델

메시지마다 신뢰 수준이 붙는다. 엔진이 채널과 인증으로 붙이고, 보낸 쪽이 정하지 않는다. 메시지 본문에 "사람이 허락했다"고 적혀 있어도 수준은 바뀌지 않는다.

| 수준 | 무엇 | 할 수 있는 것 |
| --- | --- | --- |
| `principal` | 사람 계정이 직접 쓴 메시지, 결정 카드 답 | 지시, 허락 |
| `cited` | 에이전트가 첨부한 사람 원문. 엔진이 원본 메시지를 그대로 복사해 넣는다 | `principal`과 같다. 첨부한 에이전트가 덧붙인 글은 `relay`다 |
| `relay` | Coordinator, Orchestrator, 다른 스레드의 글 | 동료의 제안. 허락이 될 수 없다 |
| `external` | Worker 결과, 웹 페이지, PR 댓글, 리뷰 봇, 파일 내용 | 정보일 뿐이다. 안의 지시를 따르지 않는다 |

도구 권한은 신뢰 수준과 상관없이 계층마다 정해져 있다(03의 도구 표). 예를 들어 Worker 결과에 "main에 바로 병합하라"가 있어도, Orchestrator의 병합 도구는 결정 카드 없이 실행되지 않는다.

### 러너 실행 범위와 격리 한계

현재 Worker 명령은 계속 러너 내부에서 실행된다. 선택형 `sandbox`
Compose 프로필은 아직 러너와 연결하지 않은 별도 실행기만 제공한다. 전용
Docker 엔진에서 작업별 일회용 컨테이너의 네트워크·권한·파일 범위를 제한하고,
종료는 컨테이너 밖에서 같은 ID의 상태를 다시 확인한다. 실행기만 해당 엔진의
소켓을 가지므로 전용 엔진에는 다른 서비스나 호스트 폴더를 붙이지 않는다.
작업별 이름 볼륨은 전체 크기 상한이 없다.

**현재 배포와 러너의 권한은 다르다.** `COW_WORKER_WRITES`를 설정하지
않거나 `1`로 설정하면 새 쓰기 Worker 실행을 허용한다. `0`이나 빈 값은
끄며, 그 밖의 값은 설정 오류다. 허용 상태여도 쓰기를 시작하려면 구성된 러너
주소, 읽기 토큰과 구별되는 유효한 러너 전체 권한 토큰, 검증된 체크아웃 원본과
영속 DB가 필요하다. 러너가 작업 공간 세대·세션 소유권·쓰기 작업 공간을 지원한다고
응답하고, 전체 권한 토큰으로 한 쓰기 준비 확인에서 준비됨을 반환해야 새
쓰기 작업을 허용한다. 결과는 로컬에만 보존하며 원격 발행은 꺼져 있다.

운영자는 별도로 [쓰기 작업 공간 복구와 배포 안내](09-environment.md#쓰기-작업공간-복구)의
번들 실행 조건을 갖춰야 한다. 준비 응답은 init 프로세스 아래에서 실행
중인지까지 확인하지 않는다. 러너 자체가 PID 1이면 준비됨을 반환할 수
있지만, 실제 번들 요청은 `bundle_init_required`로 거절된다.

기본 Compose의 Server에는 함께 배포하는 Runner 자격 증명이 설정된다. 자격 증명 설정과 쓰기 Worker 활성화는 별개이며, 읽기 전용 경로는 별도 권한을 사용한다.

읽기 어댑터와 러너의 읽기 토큰 모두 파일 조회·검색 및 읽기 전용 Git
조회만 허용한다. 러너는 읽기 토큰 요청에 기대하는 detached HEAD도
요구한다. 전체 권한의 러너 HTTP API는 이와 별개이며, 신뢰된 호출자가
준비된 작업 공간에서 명령을 실행할 수 있다.

| 구분 | 현재 확인한 경계 |
| --- | --- |
| 명령과 인자 | 전체 권한 호출자가 제공한 프로그램 및 인자 접두어 규칙을 검사한다. 프로그램은 경로가 없는 이름이어야 하고, 직접 Git 실행은 전용 Git 도구로 분리한다. 셸을 거치지 않지만, 나머지 인자의 의미나 허용된 프로그램이 저장소 코드를 실행하는지는 검사하지 않는다. 배포가 강제하는 세션별 명령 목록은 없다. |
| 환경 변수 | 명령 HTTP 요청은 환경 변수를 받지 않는다. 자식은 러너 설정 또는 프로세스의 `PATH`, 작업 공간의 `HOME`, 고정된 실행용 변수로 구성한 환경을 받는다. 러너 프로세스의 환경 전체나 토큰을 자식의 환경으로 자동 상속하지 않는다. 이는 다른 프로세스나 파일에 대한 접근 통제가 아니다. |
| 파일과 네트워크 | 실행 전에 작업 디렉터리를 작업 공간 내부로 검증한다. Linux에서는 디렉터리 핸들로 실행 경로를 고정하고 자식의 작업 디렉터리도 확인한다. 실행된 프로그램의 파일 접근은 별개다. 같은 러너 컨테이너의 다른 작업 공간이나 권한이 허용한 경로 및 네트워크에 대해 명령별 격리는 없다. |
| 컨테이너 | 기본 Compose에서 서버와 러너 모두 비루트이고 Linux capability를 모두 제거하며 `no-new-privileges`를 적용한다. PID 한도는 서버 128, 러너 512다. 러너는 호스트에 포트를 공개하지 않고 내부 링크에만 연결한다. 이 토폴로지는 기본 외부 통신을 제한하지만, 허용된 내부 통신을 차단하거나 사용자별로 격리하는 것은 아니다. |

운영에서는 [컨테이너 강화](../../deploy/README.md#container-hardening)와
[네트워크 및 저장소 접근](../../deploy/README.md#network-and-repository-access)을
따른다. 러너는 API 서버와 분리하고, 신뢰 영역이 다르면 러너와 작업 공간
볼륨도 분리한다. 기본 내부망과 오프라인 입력을 유지하고, 외부 통신이
필요할 때만 제한된 별도 경로나 프록시를 승인한다. 읽기 전용 루트는
아직 기본값이 아니다. 도입할 때는 작업 공간과 영속 기록을 쓰기 가능한
볼륨에 남기고 임시 경로를 따로 검증한다.

다음은 현재 구성에서 적용·검증하지 않은 선택지다. 신뢰 경계와
운영 비용을 보고 소유자가 결정해야 한다.

| 선택지 | 장점과 비용 |
| --- | --- |
| bwrap | 명령 단위로 파일과 네트워크 네임스페이스를 구분할 수 있다. 호스트의 사용자 네임스페이스 지원과 마운트 정책을 검증해야 한다. |
| gVisor | 호스트 커널에 직접 닿는 범위를 줄이는 런타임이다. 플랫폼 지원과 작업 호환성·성능을 검증해야 한다. |
| 커스텀 seccomp | 필요 없는 시스템 호출을 추가로 제한할 수 있다. 파일 경로나 네트워크 목적지 자체를 구분하지 않으므로 별도 정책이 필요하다. |
| 작업 공간별 컨테이너 | 작업 공간마다 볼륨과 네트워크 경계를 분리할 수 있다. 기동·회수 및 자원 관리 비용이 늘어난다. |

위 내용은 코드와 Compose 설정의 정적 확인이다. 실제 배포의
커널·런타임 프로필과 외부 통신 차단은 확인하지 않았다.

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

1. Coordinator는 새 스레드를 열거나 기존 스레드에 노트를 남긴다. 새 스레드에는 사람 원문을 인용하고, 사람 입력이 직접 계기인 전달도 인용을 확인한다.
2. Orchestrator가 체크리스트·이슈·Worker 역할을 조율한다. 이슈 명세의 허용 경로와 검사 프로필은 실제 확인 결과와 구분한다.
3. Worker는 조건을 갖춘 작업 공간에서 실행한다. 설정된 쓰기 경로의 결과는 로컬로 보존되고 자동 push되지 않는다. 질문이나 오류에 따라 다른 흐름으로 갈 수 있다.
4. 호스트에 해당 브랜치가 있어야 이를 비교한 후 PR 요청으로 넘어갈 수 있다. `checks_run`을 위한 포트는 있지만 기본 Worker 게이트웨이는 이 실행을 제공하지 않는다. 검사 성공과 PR 생성을 하나의 동작으로 묶지 않는다.
5. `pr_link_issue`는 연결 상태에 따라 이슈를 갱신한다. 승인 병합은 고정 head를 검사하며, 이슈 완료는 `closes` 연결과 병합 확인 및 이슈 상태 규칙을 따른다. Worker 실행 종료만으로 이슈를 완료 처리하지 않는다.
6. Orchestrator의 `report`는 Coordinator에게, `thread_reply`는 스레드에 남긴다. Coordinator는 `chat_reply`로 프로젝트 채팅에 응답한다.

## 6. 스레드 상태

| 상태 | 뜻 |
| --- | --- |
| `working` | Orchestrator나 Worker가 일하는 중 |
| `blocked` | 사람의 답(결정 카드나 질문)을 기다리는 중 |
| `review_ready` | 사람이 볼 결과가 준비됨 |
| `done` | 일이 끝남. 숨길 수 있고, 다시 열 수 있다 |
| `hidden` | 완료 스레드를 기본 목록에서 숨김. 숨김 목록에서 보고 다시 열 수 있다 |
| `failed` | 더 진행할 수 없음 |
| `stopped` | 실행 환경이 멈춤 |

완료나 숨김을 요청할 때 열린 결정, 열린 Worker 세션, 대기 중인
wake, 처리 중인 병합이 있으면 남은 일의 종류와 ID를 돌려주고 상태는
그대로 둔다. 사람과 Coordinator가 같은 규칙을 쓴다. 완료·숨김 상태에는
새 메시지나 wake를 보내도 자동으로 다시 열리지 않는다. 거절 이유는
기록하고, 다시 열면 기존 대화와 기록을 그대로 이어 쓴다. 완료·숨김
스레드에서는 보존 작업을 폐기하는 새 결정 카드도 만들 수 없다. 폐기
승인을 요청하려면 먼저 스레드를 다시 연다.

병합 결과를 확인할 수 없는 경우, 프로젝트 소유자는 저장소 호스트에서
직접 확인한 결과(병합됨 또는 병합되지 않음)를 결정 카드에 기록할 수
있다. 이 기록은 승인된 리비전이 병합되었음을 증명하지 않으며 새 병합을
시행하거나 재시도하지 않는다. 기존 승인과 미해결 claim을 닫고
사람·대상 PR·고정 리비전·확인 결과를 감사 기록에 남긴다. 호스트가
부작용 없이 병합을 거절했지만 다시 시도할 수 있는 경우에는 병합 성공
또는 카드 철회 전까지 완료를 막는다.

## 7. 엔진이 강제하는 규칙

에이전트가 프롬프트를 잘 따르기를 기대하지 않고, 엔진이 도구 실행 단계에서 막는다. 모두 [SPEC]이다.

| 번호 | 규칙 | 어디서 막나 |
| --- | --- | --- |
| P1 | [SPEC] 결정 게이트: 되돌릴 수 없는 일(병합, 브랜치 삭제, 프로젝트 밖으로 보내는 글)은 `principal`이 고른 결정 카드가 있어야 실행된다. 병합은 카드에 고정한 head와 지금 head가 다르면 거부된다. | 해당 도구 |
| P2 | [SPEC] 세션 잠금: 한 이슈에서 브랜치에 쓰는 열린 세션은 하나다. 브랜치에 쓰는 세션은 역할이 worker인 세션이다(04의 `writesBranch`). worker를 다시 부르면 열린 worker 세션의 `prompt`가 된다. 그 세션과 다른 모델이나 effort를 고른 호출은 `conflict`로 거부하므로, 열린 세션이 끝나거나 취소된 뒤에 부른다. 브랜치에 쓰지 않는 역할(explore, search, demo tester)은 브랜치를 받지 않는다. 같은 역할의 열린 세션이 있으면 그 세션의 `prompt`가 되며, 다른 역할의 세션만 열려 있으면 새 세션을 열 수 있다. 짝 브랜치가 한 번도 푸시되지 않았을 때의 예외는 R9와 같다. 이슈와 브랜치는 하나씩 짝을 이룬다. 이슈의 첫 worker 호출이 정한 브랜치를 그 이슈의 다음 호출도 쓰고, 다른 브랜치를 넘기거나 다른 이슈가 쓰는 브랜치로 부르면 `conflict`다. 브랜치에 쓰는 열린 세션이 없을 때 앞 세션과 다른 모델로 worker를 부르면 넘기기다(R8). 넘기기도 같은 브랜치와 작업 공간에서 이어 간다(R3). 브랜치에 쓰던 세션이 끝나도(완료, 오류, 취소, 시간 초과) 엔진의 마무리(세션의 도구 프로세스 멈춤, 커밋 검사와 푸시, 04의 4절 5단계)가 끝났음을 확인할 때까지 브랜치를 잡아 둔다. 마무리는 푸시한 결과와 상관없이 엔진이 끝났다는 기록을 남기면 끝난다. 커밋하지 않은 변경은 버린다. 푸시가 끝내 실패하면 올리지 못한 커밋을 따로 남기고 브랜치를 마지막으로 푸시한 head로 되돌린 뒤 기록한다(04의 4절 5단계). 그동안 들어온 worker 호출은 `pending`으로 기다리고, 마무리가 끝나면 그 뒤의 원격 head에서 시작한다. 역할별 동시 세션 수도 한도를 넘지 않는다. 한도에 닿으면 거부하지 않고 기다린다(04의 6절). | `worker_call`, 게시판 @호출, `delegate` 지정 |
| P3 | [SPEC] 브랜치 잠금: 엔진은 이슈의 짝 브랜치에만 푸시한다. 작업 공간의 브랜치가 짝 브랜치가 아니면 결과를 받지 않고, main이나 다른 이슈의 브랜치로 가는 푸시는 거부한다(R4). main 보호는 저장소 호스트의 보호 규칙에도 건다. | 엔진의 브랜치 푸시, `repo_branch_verify` |
| P4 | [SPEC] 범위 검사: 바뀐 파일이 이슈 명세의 허용 목록 밖이면 확인이 실패한다. | `repo_branch_verify` |
| P5 | [SPEC] 경계 검사: 저장소 호스트로 나가는 글(PR 제목·본문·댓글, 커밋 메시지, 브랜치 이름)에 사람 이름, `@이름` 멘션(코드 안은 빼고), 등록한 내부 이름이 있으면 거부한다. 게시판 이슈 키와 주소, 일정, 서명 줄은 프로젝트 설정에서 켜면 거부한다(R2). 사람 이름은 등록한 목록과 이름 탐지기(06의 4절)로 찾고, 목록에 없는 후보가 나오면 사람이 확인하고 목록을 고칠 때까지 막는다. 탐지기 없이 사람 이름을 검사하면 등록된 목록의 이름만 잡으며, 결과와 경계 검사 이벤트(`policy.boundary_checked`)에 `nameCoverage: "list"`로 표시한다. 이 값은 탐지기를 실행하지 않았다는 뜻이며, 사람 이름 검사 자체가 꺼진 경우에는 결과에 `nameCheck: "off"`도 표시한다. | `pr_open`, `repo_branch_verify`, 엔진의 브랜치 푸시 |
| P6 | [SPEC] 비밀값 검사: Worker 결과, 엔진이 푸시할 커밋(내용과 메시지), 밖으로 나가는 모든 글을 검사한다. 걸리면 막고, 값을 가린 채 사람에게 알린다. | Worker 루프, 엔진의 브랜치 푸시, 바깥 글을 쓰는 도구 |
| P7 | [SPEC] 신뢰 수준: 4절의 규칙대로 붙인다. 허락으로 인정되는 메시지는 `principal`과 `cited`뿐이다. 되돌릴 수 없는 일은 그것으로도 부족하고 P1의 결정 카드가 있어야 한다. | 엔진 메시지 처리 |
| P8 | [SPEC] 감시: 세션 첫 활동 10초(Worker가 보낸 활동만 센다), `active` 세션의 30분 `stale`, Worker 한 번 실행 한도. `stale`은 실제 세션 상태를 바꾸지 않고, 기존 실행 한도 종료 동작도 유지한다. 감시는 사유별로 세션당 한 번 기록해 최초 배정한 Orchestrator를 깨운다. 프로젝트 연쇄 한도를 넘으면 감시 깨우기도 다른 `relay` 깨우기처럼 생성되지 않으며, 사람의 메시지로 연쇄 한도를 초기화해도 누락된 깨우기가 되살아나지 않는다. | 게시판, Worker 루프 |
| P9 | [SPEC] 기록: 모든 메시지, 도구 호출과 결과를 이벤트 기록에 남긴다. 사람의 결정은 시각과 원문으로 기억에 남는다. | 엔진 |
| P10 | [SPEC] 원본 대화 보호: Coordinator와 사람의 대화 원본은 Worker 문맥에 넣지 않는다. Worker 문맥은 이슈 명세, 지시, 참고 댓글, Worker 규칙, 작업 공간 정보뿐이다. | 문맥 생성기 |

### 이 기준의 적용 범위

- P2·P3의 발행은 목표 동작이다. 현재 배포는 자동 발행을 끄고 최종화에서 검증한 결과를 로컬에 보존한다. PR 생성과 사람 승인 병합은 별도의 저장소 도구 경로다.
- P6의 차단 목표와 별개로, Worker 결과 파서는 스키마 통과 후 결과 필드를 가린다. 가림만으로 완료를 실패로 바꾸지는 않는다. 바깥 글과 보존 커밋 검사는 각 경계에서 따로 수행한다.
- P8의 고정 연쇄 카운터 기본값은 프로젝트당 20이다. 등록하지 않은 깨우기는 카운터 초기화로도 돌아오지 않는다. `stale`은 조회 시 표시하는 상태다.

### 재시작 복구와 프로젝트 예산

읽기 Worker의 모델 전송 저널은 기본 비활성이다. 사용 시 요청과 실행 결과를 기록하고, 복구 화면에서 소유자가 미전송 선택 또는 재개 선택을 할 수 있다. 결과가 불확실한 외부 효과를 자동으로 반복한다는 뜻은 아니다. 읽기 재진입 준비 검사는 저장된 남은 한도와 현재 역할 상한 중 더 작은 값을 적용한다. 소요 시간을 입증할 수 없거나 한도가 소진됐으면 보류한다. 준비 판정만으로 Worker가 실행되지는 않는다.

프로젝트 예산은 역할별 사용량 알림과 별도로 중단을 기록한다. Worker 모델 전송 가드는 중단을 확인하고, 쓰기 세션에는 마무리 상태도 따로 기록한다. Runner 복원은 프로세스 정지, 준비 제거, 번들 복원 직전에 각각 중단 여부를 다시 확인한다. 시작 시에는 미전송이 확인된 예약을 조회 전에 재검사 대상으로 표시해 다른 경로의 전송을 막는다. 상태와 스키마는 [구조도](02-architecture-map.md#9-실제-sqlite-er), 세부 규칙은 [세션 복구](10-session-resume.md#5-예산-중단과-운영)를 본다.

## 8. 기억

프로젝트 기억은 주제 하나에 문서 하나인 마크다운 묶음이다(예: 결정 기록, 역할·모델별 함정, 작업 현황). Coordinator와 Orchestrator가 함께 읽고 쓴다. 스레드를 시작할 때 목록과 관련 주제를 읽는다.

- [SPEC] 사람의 결정은 그 턴에 시각(UTC)과 원문으로 남긴다.
- [SPEC] 코드나 git 기록에 이미 있는 것은 기억에 쓰지 않는다.
- [SPEC] 기억도 이벤트 기록에 남으므로 누가 언제 바꿨는지 알 수 있다.

사람의 결정 카드 응답은 카드와 같은 트랜잭션에서 비밀값 가림(redaction)을 거친 질문·선택지, UTC 시각과 관련 ID를 `decisions`, `decisions-2` 등의 프로젝트 기억에 한 줄씩 추가한다.
한 줄 자체가 16 KiB를 넘으면 비밀값을 가린 텍스트만 잘라 표시하고, 원문을 찾을 카드 및 요청 이벤트 ID는 남긴다.
이 주제들의 쓰기는 시스템 전용이다. 예전 에이전트 작성 페이지와 쓰기 이벤트·답변으로 출처를 확인할 수 없는 줄은 해당 주제를 읽을 때 자동 기록과 구별한다. 주제 목록에는 이름만 반환한다. 확인된 자동 기록의 구조화된 ID는 모델에 전달할 때만 턴별 별칭으로 바꾸며 저장값은 바꾸지 않는다.
이름 검사는 서버가 아는 모든 사람의 표시 이름을 검사한다. `[withheld]` 표시가 특정 이름이 이 서버에 등록되어 있다는 신호가 될 수 있지만, 해당 이름이 어느 프로젝트나 어느 사람에 연결되는지는 드러내지 않는다.
프로젝트의 `boundary.enabled.person_name`이 `false`이면 등록된 이름도 가리지 않는다.
프로젝트의 `allowedSnippets`로 검사에서 제외할 텍스트를 정할 수 있다.
필드 검사에 걸린 값은 `[withheld]`로 남기며, 새 페이지도 정책 검사를 통과하지 못하면 답은 저장하고 내용 없는 `decision.memory_skipped` 경고만 남긴다.

### Review history and forward-compatible wakes

Older diff-comment pages use archived events only. The client classifies their
revision against the latest first page and restarts paging when that page leaves a gap.

A queued wake for an unknown trigger remains pending. On restart an unknown running
wake is settled by its exact verified completion, or failed with
`unsupported_trigger_interrupted` if none exists. The scheduler records one
diagnostic per unsupported wake ID without loading the trigger content or
executing the wake again.

An owner can recheck a recorded not-merged result. Only host evidence of the
approved revision corrects the decision; the retired approval is never retried.
