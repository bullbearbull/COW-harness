# 운영 환경 변수

아래 기본값은 직접 실행 기준이다. Compose가 덮어쓰는 값은 별도로 표시했다.
`필수`는 프로그램 시작에 필요하며, `조건부`는 해당 기능을 구성할 때 필요하다.
값을 바꾼 뒤에는 해당 프로세스를 다시 시작한다.
Compose로 배포한 경우 `docker compose restart`로는 환경 변수 변경이 적용되지 않으니 `docker compose up -d`로 컨테이너를 다시 만든다.

표에서 **비밀**로 표시한 값은 읽는 앱의 환경에서만 주입한다. 앱은 이 값을
DB나 로그에 저장하지 않는다. 예외적으로 웹 화면에 직접 입력한 소유자 토큰은
서버 환경을 읽는 것이 아니라 API 인증에 사용되며, 브라우저 세션 저장소에
보관될 수 있다. 실제 값을 설정 예시, 모델 JSON, 소스 또는 명령행에 넣지 않는다.

## 서버

| 이름 | 읽는 앱 | 기본값 | 필수 여부 | 설명 |
| --- | --- | --- | --- | --- |
| `COW_DATABASE` | 서버 | `data/cow.db`; Compose `/data/cow.db` | 선택 | SQLite 파일 경로. `:memory:`는 휘발성이다. |
| `COW_HOST` | 서버 | `127.0.0.1`; Compose 컨테이너 `0.0.0.0` | 선택 | HTTP 리스너 주소. Compose 호스트에는 루프백으로만 포트를 연다. |
| `COW_PORT` | 서버 | `8787`; Compose `8080` | 선택 | API와 빌드된 웹 화면의 포트. |
| `COW_PAUSE_WORKER_DISPATCH` | 서버 | `0` | 선택 | `1`은 복구 중 새 배정과 대기 중 배정 실행을 멈춘다. 정리 API는 동작한다. |
| `COW_MCP` | 서버 | 꺼짐 | 선택 | `1`에서만 읽기 전용 `POST /mcp`를 연다. MCP 2026-07-28만 지원한다. |
| `COW_MCP_READ_TOKEN` | 서버만 | 없음 | 선택, 비밀 | URL에 안전한 영문·숫자·`-_.~`만 24–4096자, 공백 없음, 소유자 토큰과 달라야 한다. MCP가 켜졌을 때만 소유자 프로젝트 읽기에 쓴다. |
| `COW_OWNER_HANDLE` | 서버 | `owner` | 선택 | 소유자 핸들. 기존 프로젝트 소유권을 이전하지 않는다. |
| `COW_OWNER_NAME` | 서버 | `Owner` | 선택 | 새 소유자의 표시 이름. |
| `COW_OWNER_TOKEN` | 서버 | 없음 | 필수 | **비밀**. API의 소유자 Bearer 토큰, 최소 24자. |
| `COW_PROJECT_KEY` | 서버 | `APP` | 선택 | 시작할 프로젝트의 키. |
| `COW_PROJECT_NAME` | 서버 | `Project` | 선택 | 새 프로젝트의 표시 이름. |
| `COW_MODELS` | 서버, 로컬 모델 진단 CLI | 없음 | 필수 | 모델 별칭을 설정에 연결하는 JSON 객체. 키 값은 금지하고 환경 변수 이름만 넣는다. |
| `COW_COORDINATOR_MODEL` | 서버 | 없음 | 필수 | Coordinator 초기 배정 모델의 카탈로그 별칭. |
| `COW_ORCHESTRATOR_MODEL` | 서버 | Coordinator 모델과 같음 | 선택 | Orchestrator 초기 배정 모델의 카탈로그 별칭. |
| `COW_ORCHESTRATOR_EFFORT` | 서버 | 미지정 | 선택 | Orchestrator 초기 effort: `low`, `medium`, `high`, `max`. |
| `COW_AGENT_TURN_MAX_STEPS` | 서버 | `25` | 선택 | Coordinator·Orchestrator 한 차례의 모델 응답 횟수 한도. 공백이나 앞자리 0 없는 10진 정수 1–1000만 허용한다. |
| `COW_PROVIDER_KEY_ORIGINS` | 서버, 모델 진단 CLI | 추가 허용 목록 없음 | 선택 | 키 변수별 추가 승인 HTTP(S) origin의 JSON 객체. 키 값이나 경로는 넣지 않는다. |
| `COW_PLAN_PRESETS_ENABLED` | 서버, 라이브 진단 CLI | 전부 비활성 | 선택 | 공급자가 허용한 구독 프리셋의 기본 ID를 쉼표로 구분한다. |
| `ANTHROPIC_BASE_URL` | 서버 | Anthropic 프리셋 주소 | 선택 | 레거시 `provider: anthropic` 설정의 주소. 명시한 `baseURL`보다 우선하지 않으며 키 전송 권한을 주지 않는다. |

## 저장소 호스트

| 이름 | 읽는 앱 | 기본값 | 필수 여부 | 설명 |
| --- | --- | --- | --- | --- |
| `COW_REPO_HOST` | 서버 | 연결 안 함 | 선택 | `github` 또는 읽기 전용 `local-git`; 저장소 하나로 범위를 제한한다. |
| `COW_REPO_OWNER` | 서버 | 없음 | 조건부 | 저장소 호스트를 선택했을 때 소유자 이름. |
| `COW_REPO_NAME` | 서버 | 없음 | 조건부 | 저장소 호스트를 선택했을 때 저장소 이름. |
| `COW_GITHUB_TOKEN` | 서버 | 없음 | 조건부 | **비밀**. GitHub 호스트를 사용할 때만 필요하다. |
| `COW_GITHUB_API_URL` | 서버 | `https://api.github.com` | 선택 | GitHub REST HTTPS 주소. 사용자 정보, 쿼리, 프래그먼트 금지. |
| `COW_GITHUB_GRAPHQL_URL` | 서버 | 공개 GitHub 주소 또는 REST의 `/api/v3`에서 유도 | 조건부 | 다른 REST 주소에서 GraphQL 브랜치 삭제를 쓰려면 HTTPS 주소를 명시한다. |
| `COW_LOCAL_GIT_DIR` | 서버 | 없음 | 조건부 | `local-git`로 읽을 서버 내부 Git 디렉터리의 절대 경로. |

## 러너와 웹 개발 서버

| 이름 | 읽는 앱 | 기본값 | 필수 여부 | 설명 |
| --- | --- | --- | --- | --- |
| `COW_RUNNER_URL` | 서버 | 연결 안 함; Compose `http://runner:8788` | 선택 | 러너 HTTP(S) 주소. 공개 호스트에는 HTTPS를 사용한다. |
| `COW_RUNNER_ALLOW_PRIVATE_NETWORK` | 서버, 러너 | `0`; Compose `1` | 선택 | 러너의 비루프백 바인딩과 서버의 사설 주소·단일 라벨 호스트 HTTP 연결에 필요한 옵트인. 비루프백 HTTP에는 아래의 평문 전송 옵트인도 필요하다. |
| `COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC` | 서버 | `0`; Compose `1` | 비루프백 HTTP에 필수 | `1`이면 사설 러너에 bearer 토큰과 요청 본문(저장소 내용 포함)을 암호화 없이 전송한다. 러너 포트를 공개하지 않는 신뢰하는 격리 네트워크에서만 사용한다. 비루프백 HTTP에서 평문 허용을 끄려면 먼저 러너 URL을 HTTPS로 바꾼 뒤 이 값을 `0`으로 설정한다. |
| `COW_WORKER_WRITES` | 서버 | `1` (미설정 시) | 선택 | `1`은 켜고 `0` 또는 빈 값은 끈다. 그 외 값은 오류다. 기존 러너 전체 권한 토큰, 검증된 저장소 읽기 경로, 영속 DB, 러너의 준비 취소·종료 확인·번들 기능을 모두 확인해야 작업공간 쓰기를 시작한다. 결과는 발행하지 않고 보존한다. |
| `COW_JOURNAL_READ_WORKERS` | 서버 | 꺼짐 | 선택 | 실험 기능. `1`은 검증한 Anthropic 및 MiniMax Messages 어댑터에서만 읽기 Worker의 모델 입력·응답 사본을 DB에 남긴다. 아직 세션 삭제와 함께 지워지지 않으므로 삭제 요구가 있는 데이터에는 켜지 않는다. |
| `COW_RUNNER_HOST` | 러너 | `127.0.0.1`; Compose `0.0.0.0` | 선택 | 리스너 주소. Compose는 러너의 호스트 포트를 공개하지 않는다. |
| `COW_RUNNER_PORT` | 러너 | `8788` | 선택 | 리스너 포트, 1–65535. |
| `COW_RUNNER_ROOT` | 러너 | `/workspaces`; 이미지·Compose `/runner-data/workspaces` | 선택 | 작업공간 데이터의 절대 경로. |
| `COW_RUNNER_TOKEN` | 러너, 서버 | 없음 | 필수 | **비밀**. 기존 전체 권한 토큰, 공백 없는 표시 ASCII 24자 이상. 읽기 토큰과 달라야 하며 쓰기와 복구에 사용한다. Compose 서버는 아래의 별도 설정이 없으면 정확히 `http://runner:8788`에만 번들 토큰을 사용한다. |
| `COW_SERVER_RUNNER_TOKEN` | Compose 설정 | 미설정 | 사용자 지정 러너 쓰기 시 필수 | **비밀**. 사용자 지정 러너의 전체 권한 토큰을 서버에만 전달한다. 쓰기를 끄고 복구할 작업이 없으면 빈 값으로 설정해 서버에 전체 토큰을 주지 않는다. |
| `COW_RUNNER_READ_TOKEN` | 서버, 러너 | 없음 | 조건부 | **비밀**. 보호된 읽기에만 쓰는 두 앱의 동일 토큰. 전체 토큰과 달라야 하며 표시 ASCII 24자 이상. 비우면 러너 읽기 인증이 꺼진다. |
| `COW_RUNNER_COMMAND_PATH` | 러너 | 미설정 시 러너 프로세스의 `PATH`; 그도 없으면 빈 값 | 선택 | 허용된 명령에 전달하는 검색 경로. 설정값을 명시적으로 비우면 러너 시작 설정이 거부된다. |
| `COW_API_URL` | 웹 개발 서버(Vite) | `http://127.0.0.1:8787` | 선택 | Vite의 `/api` 프록시 대상. 웹 빌드나 브라우저 환경 변수는 아니다. |

### 쓰기 작업공간 복구

- 러너는 압축 전송 한도 외에 체크아웃의 변경 블롭과 경로별 저장
  오버헤드를 검사한다. 늘어나는 파일을 펼치기 전 256 MiB 고정
  예산과 볼륨의 남은 공간을 모두 확인한다. 전체 시드에도 같은 예산을 적용한다.
- 가져오기 도중 index나 파일을 바꾼 뒤 ref 이동 전에 중단됐다면
  이전 SHA에 있어도 더러운 체크아웃을 다시 쓰지 않는다.
  작업공간과 기존 브랜치·보존 ref를 두고 운영자가 정리할 때까지 잠근다.
  작업공간을 삭제하거나 변경분을 초기화하려면 소유 세대, 프로세스 종료,
  보존 자료를 운영자가 먼저 확인한다.
- 프로세스 저널이 불완전하면 기존처럼 쓰기 및 불확실한 정리를 거절한다.
  기존 러너와 그 작업 프로세스를 모두 멈추고, 같은 볼륨을 사용하는 다른
  러너가 없음을 운영자가 확인한다. 전용 PID 네임스페이스의 PID 1로
  러너를 시작하면서 `node ./main.js --confirm-stopped-runtime-journal-recovery`를
  한 번만 사용한다. 호스트 PID 네임스페이스나 다른 서비스를 공유하는
  컨테이너에서는 실행하지 않는다.
- 번들 작업용 러너는 자식 프로세스를 회수하는 init 아래에서 실행한다.
  기본 Compose의 `init: true`를 유지하고 직접 실행할 때는 `docker run --init`을 사용한다.
  Node가 PID 1이면 러너는 시작 시 한 번 경고하고, 시드와 체크포인트를
  포함한 새 번들 가져오기·내보내기를 `bundle_init_required`로 거절한다.
- 위 확인이 끝난 경우에만 전용 PID 네임스페이스에서 복구용
  Compose 오버라이드(`init: false`, `restart: "no"`, 위 명령)로
  러너만 한 번 실행한다. 같은 볼륨을 다른 러너나 작업이 사용하지 않게
  유지한다. 이전 러너, 복구 런타임, 다음 정상 러너를 동시에 띄우지 않는다.
- 복구 명령은 기존 프로세스·저장소 확인을 거쳐 이전 저널을 같은 볼륨에
  보존하고, 검증한 빈 저널에 일회용 증표를 남긴 뒤 HTTP 없이 종료한다.
  실패하면 이번 시도에서 쓴 증표를 삭제하고 그 삭제를 동기화한 뒤 오류로
  종료한다. 증표 발행 전 실패는 이전 증표를 덮어쓰지 않는다.
  증표 삭제나 삭제 뒤 디렉터리 동기화가 실패하면 러너가
  `Runner recovery could not durably retire its failed handoff.`라고 경고한다.
  이 경고가 나오면 정상 시작이나 롤백을 시도하지 말고 먼저 볼륨을 점검한다.
- 복구 프로세스의 정상 종료를 확인한 뒤, 같은 호스트가 재부팅되기 전에
  같은 볼륨 하나를 붙여 복구 오버라이드를 뺀 기본 Compose(`init: true`)로
  러너를 시작한다. 정상 시작은 이전 PID 항목을 복구하지 않고, 빈 저널과
  증표가 일치할 때 증표를 한 번만 소비해 번들 작업을 다시 허용한다.
  증표 없음·변경·소비 중 중단 등으로 확인할 수 없으면 계속 차단한다.
  증표나 저널을 복사·재사용·수동 삭제하지 말고 다시 확인 후 복구한다.
- 대상 저장소의 번들 unpack이 중단돼 임시 pack 정리를 확인할 수 없거나
  이전 형식의 번들 저장소 소유를 확인할 수 없으면 오프라인 복구를
  거절한다. 임시 번들 표시를 지워 복구를 우회하지 않는다. 격리 폴더만
  쓰던 unpack은 빈 전용 런타임을 확인한 뒤 시작 정리로 처리할 수 있다.
  실행 중에는 커널이 그룹 부재를 확인해야 펜스를 풀 수 있다. 종료 조회와
  준비 취소는 부재가 미확인된 `absence_unverified`와 부재 확인 후 정리만
  남은 재시도 가능 상태 `cleanup_failed`를 구별한다.
- 대상 저장소의 unpack이 중단됐거나 복구 증표가 아직 소비되지 않았다면
  이 버전 이상의 러너로 정리와 정상 시작을 마친 뒤에만 이전 러너로
  되돌린다. 오프라인 실행이 남긴 빈 저널은 정상 시작이 다시 기록할 때까지
  미완료로 남는다. 증표 삭제 뒤 저널을 다시 기록하기 전에 중단되면
  사전 점검이 롤백을 거절한다. 이전 버전이 작성한 빈 저널은 이 상태를
  구분할 수 없으므로, 이전 버전에서 복구하다 중단했다면 사전 점검의
  통과만으로 판단하지 말고 현재 버전으로 복구 및 정상 시작을 확인한다. 이전 러너의 오프라인
  복구는 빈 PID 네임스페이스를 확인해도 디스크의 임시 pack 정리까지
  입증하지 못한다.
- Compose에서 서버 복구·쓰기 승인을 마친 뒤에도 대역이나 실제 워커에
  저장소 호스트 토큰을 보내지 않는다. 브랜치 발행과 PR 생성은 이 연결에
  들어 있지 않다.

## 전용 샌드박스 프로필

| 이름 | 읽는 앱 | 기본값 | 필수 여부 | 설명 |
| --- | --- | --- | --- | --- |
| `COW_DOCKER_SOCKET` | Compose | 사용 가능한 기본값 없음 | `sandbox` 프로필에서 필수 | 전용 엔진 호스트에서 보이는 Docker 소켓 절대 경로. 실행기 서비스에만 붙인다. |
| `COW_DOCKER_SOCKET_GID` | Compose | `0` | 해당 그룹이 다를 때 | 전용 엔진 호스트가 가진 소켓의 숫자 그룹 ID. |

전용 엔진의 `dev.cow-harness.sandbox-engine=dedicated` 라벨이 없으면
실행기가 요청을 거절한다. 아직 Worker에는 연결하지 않는다.

## 공급자 자격증명

모두 **비밀**이며 기본값은 없다. 선택한 공급자·모델에서만 필요하다.
해당 키가 비어 있으면 원격 모델을 사용할 수 없으며, 키 없는 명시적 로컬
어댑터에서는 키가 필요 없다. 구독 키를 설정해도 플랜이 활성화되지는 않는다.
[구독 플랜 안내와 사용자 책임](08-model-adapters.md#구독-플랜-사용-시-주의)을 확인한다.

| 이름 | 읽는 앱 | 기본값 | 필수 여부 | 설명 |
| --- | --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | 서버, 라이브 진단 CLI | 없음 | 조건부 | Anthropic의 기본 키 이름. |
| `ZAI_API_KEY` | 서버, 라이브 진단 CLI | 없음 | 조건부 | Z.AI 종량제 전용. |
| `MINIMAX_API_KEY` | 서버, 라이브 진단 CLI | 없음 | 조건부 | MiniMax 종량제 전용. |
| `STEPFUN_API_KEY` | 서버, 라이브 진단 CLI | 없음 | 조건부 | StepFun 종량제 전용. |
| `QWENCLOUD_API_KEY` | 서버, 라이브 진단 CLI | 없음 | 조건부 | 싱가포르 QwenCloud 종량제 전용. |
| `ZAI_CODING_PLAN_API_KEY` | 서버, 라이브 진단 CLI | 없음 | 조건부 | Z.AI Coding Plan 전용. |
| `MINIMAX_M_PLAN_API_KEY` | 서버, 라이브 진단 CLI | 없음 | 조건부 | MiniMax M Plan 전용. |
| `STEPFUN_PLAN_API_KEY` | 서버, 라이브 진단 CLI | 없음 | 조건부 | StepFun Step Plan 전용. |
| `QWENCLOUD_TOKEN_PLAN_API_KEY` | 서버, 라이브 진단 CLI | 없음 | 조건부 | QwenCloud Token Plan 전용. |
| `apiKeyEnv`에 지정한 사용자 변수 | 서버, 로컬 모델 진단 CLI | 없음 | 조건부 | 커스텀 공급자 전용 키. 예시의 `LAN_MODEL_KEY`, `HOSTED_MODEL_KEY`, `CUSTOM_MODEL_API_KEY`는 고정 이름이 아니다. |

## 수동 진단과 런타임

| 이름 | 읽는 앱 | 기본값 | 필수 여부 | 설명 |
| --- | --- | --- | --- | --- |
| `COW_SMOKE_RUN` | 서버 스모크 CLI | 실행 안 함 | 조건부 | `1`일 때만 명시적으로 실행한다. 외부 모델이면 비용이 발생할 수 있다. |
| `COW_SMOKE_MODEL` | 서버 스모크 CLI | 없음 | 조건부 | 스모크 실행 시 키 값 없는 모델 설정 JSON 하나. |
| `COW_ADAPTER_LIVE_ANTHROPIC_MODEL` | 서버 라이브 진단 CLI | `claude-opus-4-6` | 선택 | Anthropic 모델 ID를 바꾼다. |
| `COW_ADAPTER_LIVE_ZAI_MODEL` | 서버 라이브 진단 CLI | `glm-5.3` | 선택 | Z.AI 종량제 모델 ID를 바꾼다. |
| `COW_ADAPTER_LIVE_MINIMAX_MODEL` | 서버 라이브 진단 CLI | `MiniMax-M4` | 선택 | MiniMax 종량제 모델 ID를 바꾼다. |
| `COW_ADAPTER_LIVE_STEPFUN_MODEL` | 서버 라이브 진단 CLI | `step-5` | 선택 | StepFun 종량제 모델 ID를 바꾼다. |
| `COW_ADAPTER_LIVE_QWENCLOUD_MODEL` | 서버 라이브 진단 CLI | `qwen4-max` | 선택 | QwenCloud 종량제 모델 ID를 바꾼다. |
| `COW_ADAPTER_LIVE_OPENAI_API_KEY` | 서버 라이브 진단 CLI | 없음 | 조건부 | **비밀**. 일반 OpenAI 호환 진단용 전용 키. |
| `COW_ADAPTER_LIVE_OPENAI_BASE_URL` | 서버 라이브 진단 CLI | 없음 | 조건부 | 일반 호환 진단용 API 주소. 키의 HTTPS origin도 승인 목록에 등록한다. |
| `COW_ADAPTER_LIVE_OPENAI_MODEL` | 서버 라이브 진단 CLI | 없음 | 조건부 | 일반 호환 진단용 모델 ID. |
| `INIT_CWD` | 서버 벤치마크 CLI | 현재 작업 디렉터리 | 선택 | 벤치마크 출력 경로의 기준. 보통 패키지 관리자가 설정한다. |
| `PATH` | 러너, 서버 Git과 repo-host | 상속; 미설정 시 러너·EngineGit은 빈 값 | 런타임 | Git·명령 실행 파일 검색에 쓰는 OS 환경. |
| `NODE_ENV` | Node 도구·라이브러리 | 이미지에서 `production` | 빌드 설정 | 제품이 해석하는 COW 설정은 아니다. |
| `COREPACK_HOME` | 서버 이미지의 Corepack | 이미지에서 `/opt/corepack` | 빌드 설정 | Corepack 캐시 위치. |
| `COREPACK_ENABLE_NETWORK` | 서버 이미지의 Corepack | 런타임 이미지에서 `0` | 빌드 설정 | 런타임의 Corepack 다운로드를 막는다. |

`COW_SESSION`, `COW_WORKSPACE`는 러너가 자식 프로세스에 넣어 추적하는
표식이다. 운영자가 설정하지 않는다. 자식의 `HOME`, `LANG`, `CI` 및 Git의
격리·작성자·전송 옵션 환경도 제품이 생성하며, 임의의 서버 환경을 상속시키기
위한 설정이 아니다.

쓰기 Worker는 전체 Git 기록이 64 MiB 이하의 자체 완결 번들에 들어가는 저장소만 지원한다. 한도를 넘는 내보내기는 해당 head와 작업 공간을 잠가 운영자 확인을 기다린다.

### GitHub App 설치 토큰 발급기

발급기는 아직 운영 호출 경로나 발행에 연결하지 않았다. 네 값을 모두 비워 두면 발급기를 구성하지 않는다.

| 이름 | 읽는 앱 | 기본값 | 필수 여부 | 설명 |
| --- | --- | --- | --- | --- |
| `COW_GITHUB_APP_ID` | 서버 | 없음 | 발급기 사용 시 | GitHub App의 양의 정수 ID |
| `COW_GITHUB_APP_INSTALLATION_ID` | 서버 | 없음 | 발급기 사용 시 | 설치의 양의 정수 ID |
| `COW_GITHUB_APP_REPOSITORY_ID` | 서버 | 없음 | 발급기 사용 시 | 유일하게 허용할 저장소의 양의 정수 ID |
| `COW_GITHUB_APP_PRIVATE_KEY_FILE` | 서버 | 없음 | 발급기 사용 시 | 서버 프로세스가 보는 RSA 개인 키 파일의 절대 경로. 키 내용을 환경 변수로 받지 않는다. |
