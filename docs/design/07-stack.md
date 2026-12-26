# 기술 스택과 배포

## 1. 고른 것

| 영역 | 선택 | 이유 |
| --- | --- | --- |
| 언어 | TypeScript, Node.js 24 LTS | ACP, MCP, 모델 호출 SDK가 TypeScript를 먼저 지원한다. 엔진과 화면을 한 언어로 쓴다 |
| 저장소 구성 | pnpm workspace 모노레포 | 스키마 패키지를 엔진, 화면, 러너가 함께 쓴다 |
| 서버 | Hono | 가볍고 표준 Request/Response를 쓴다. Server-Sent Events를 지원한다 |
| 스키마 | zod, 여기서 JSON Schema를 만든다 | 도구 입력 검증, 문서, 학습 샘플의 도구 정의가 한 원본에서 나온다 |
| 데이터베이스 | SQLite(파일 하나), Drizzle ORM | 턴키 배포와 백업이 쉽다. 여러 사람이 쓰는 배포를 위해 PostgreSQL은 나중에 선택으로 더한다 |
| 모델 호출 | AI SDK(`ai`), Anthropic과 OpenAI 호환 공급자 | 세 계층 모두 모델 커넥터로 부른다. OpenAI 호환 공급자로 DeepSeek, Qwen, GLM 같은 모델도 붙인다. effort는 커넥터가 공급자별 설정으로 옮긴다. 학습한 로컬 Coordinator를 공급자 설정 하나로 바꿔 끼운다 |
| Worker 루프 | AI SDK 도구 호출, 도구 실행은 러너 | 04의 내장 Worker 루프. 바깥 에이전트 연결(ACP, `@agentclientprotocol/sdk`)은 다음 버전이다(04의 8절) |
| 도구 공개 | Hono·Zod 기반의 읽기 전용 MCP 구현 | 게시판 읽기 도구를 MCP로 연다(05) |
| 화면 | React, Vite | |
| 검사 | Biome(린트, 포맷), `tsc`, Vitest | |
| 학습 도구 | Python 3.12 이상, uv, ruff, pytest | 학습 생태계가 Python이다. 학습 라이브러리는 학습을 시작할 때 고른다 |
| 배포 | Docker Compose | 2절 |

[OPS] 실행 때 쓰는 의존성은 허용형 라이선스 여덟 가지(MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, BlueOak-1.0.0, CC0-1.0)만 받는다. 개발 도구에만 쓰고 배포물에 들어가지 않는 의존성은 MPL-2.0도 받는다(예: Vitest가 쓰는 Vite의 lightningcss). 두 허용 목록은 `scripts/license-check.mjs`에서 검사한다. [OPS] 정확한 버전은 첫 코드 PR에서 잠금 파일로 고정한다.

다음 버전의 바깥 에이전트(Claude Code, Codex 등)와 그 ACP 어댑터의 라이선스는 04의 8.1절에 적었다.

## 2. 배포

[배포 안내](../../deploy/README.md)대로 `deploy/.env`를 설정하고 그 디렉터리에서 `docker compose up -d`를 실행한다.

| 서비스 | 외부 연결과 상태 확인 | 저장소·인증 |
| --- | --- | --- |
| `server` | `127.0.0.1:8080` 한 포트로 Vite 빌드와 Hono API를 제공한다. `/api/health`가 상태 확인에 쓰인다 | `data` 볼륨에 SQLite를 둔다. 소유자 토큰과 모델 키는 서버에만 둔다 |
| `runner` | `internal: true` 네트워크만 사용하고 호스트에 포트를 열지 않는다. `/v1/health`는 러너 컨테이너 내부에서 확인한다 | root가 아닌 사용자로 실행한다. `workspaces` 볼륨 안의 `COW_RUNNER_ROOT`를 쓰며, 러너 전용 전체 권한·읽기 권한 토큰 외 비밀값은 받지 않는다 |

- 서버는 시작 시 러너 상태를 짧게 확인하되, 실패해도 API를 시작한다. `/api/health`에서 러너 시작 검사와 웹 제공 상태를 확인한다. 화면의 GET·HEAD 파일 제공 및 SPA 대체 경로는 `/api` 밖에서만 동작한다. 웹 빌드가 없거나 읽을 수 없으면 API만 제공한다.
- Compose는 `COW_RUNNER_URL=http://runner:8788`과 양쪽에 같은 `COW_RUNNER_READ_TOKEN`을 쓴다. 전체 권한인 `COW_RUNNER_TOKEN`도 기본 구성에서 서버와 번들 러너 양쪽에 제공한다. 이 평문 HTTP 연결은 격리된 내부 네트워크에서만 허용한다. `COW_REPO_HOST`에 GitHub 또는 읽기 전용 local-git를 선택할 수 있으며 앱별 기본값·필수 여부는 [환경 변수 표](09-environment.md), 배포 절차는 [배포 안내](../../deploy/README.md)에 적었다.
- **러너 API로 지금 되는 것:** 읽기 Worker는 운영자가 준비한 깨끗한 detached worktree에서 저장소 호스트가 지정한 정확한 커밋을 읽는다. 러너에는 Git 번들 반입(`/v1/workspaces/bundle-import`)과 반출(`/v1/workspaces/bundle-export`) 경로가 있다. 두 경로는 전체 권한 러너 토큰과 준비된 작업공간의 세대·소유 세션·쓰기 브랜치·기준/대상 커밋의 일치를 요구한다. 반입은 최대 64 MiB이며, 두 경로 모두 Git 원격에 접근하거나 훅을 실행하지 않는다. 자세한 조건은 [러너 안내](../../apps/runner/README.md)를 참고한다.
- **운영 서버의 쓰기 연결과 남은 것:** `COW_WORKER_WRITES`가 미설정이거나 `1`이면 쓰기 시작을 허용한다. `0`이나 빈 값은 끄며, 그 밖의 값은 설정 오류다. 쓰기를 시작하려면 읽기 토큰과 구별되는 러너 전체 권한 토큰, 검증된 체크아웃 원본, 영속 DB와 러너의 준비 확인이 필요하다([환경 변수 표](09-environment.md)). 검증한 결과는 서버에 보존하며 브랜치 발행과 PR 생성은 이 연결에 포함하지 않는다. local-git 배포도 발행하지 않는다.
- `.env`는 저장소에서 제외한다. 서버와 러너의 볼륨은 분리하며, 러너는 서버의 `.env` 파일을 전달받지 않는다. 호스트 루프백 밖으로 서버를 공개할 때는 TLS를 종료하는 프록시를 사용한다.

## 3. 저장소 구조

```text
apps/
  server/        엔진: 에이전트 런타임, 모델 커넥터, Worker 루프, 정책, 이벤트 기록, 게시판 API, MCP 서버
  web/           게시판 화면
  runner/        Worker 도구 실행과 작업 공간 관리
packages/
  protocol/      메시지, 도구, 게시판 스키마(zod)와 타입
  policy/        결정 게이트, 경계 검사, 비밀값 검사
  adapters/      다음 버전: 바깥 에이전트 어댑터(process-acp, remote, manual)
  repo-host/     저장소 호스트 연동(GitHub부터)
training/        Python: 대화 변환, 민감 정보 거르기, 내보내기, 평가
deploy/          docker-compose.yml, 이미지 정의
docs/design/     이 문서
```

Worker 루프는 엔진 안(`apps/server`)에 둔다. 러너와 함께 쓸 코드가 생기면 `packages/worker`로 옮긴다.

`apps/sandbox-launcher/`는 독립적인 Unix 소켓 실행기와 시험을 담는다.
`deploy/Dockerfile.sandbox{,-launcher}`와 선택형 `sandbox` 프로필은 전용
Engine에만 쓰며, 기존 러너의 Worker 실행 경로는 바뀌지 않는다.

## 4. 확인 명령

[OPS] 이 저장소의 PR은 병합하기 전에 head에서 아래 명령이 모두 통과해야 한다. 코드가 생기는 PR부터 해당 줄을 쓴다. 제품이 사용자 프로젝트에서 돌리는 확인 명령은 이것과 별개로, 프로젝트 설정의 확인 명령 묶음(05의 `IssueSpec.checkProfile`)으로 정한다.

| 대상 | 명령 |
| --- | --- |
| 의존성 | `pnpm install --frozen-lockfile` |
| 린트·포맷 | `pnpm biome ci .` |
| 타입 | `pnpm -r typecheck` |
| 테스트 | `pnpm -r test` |
| 라이선스 | `pnpm license:check` (허용 목록 밖 라이선스가 있으면 실패) |
| 학습 도구 | `uv sync --frozen`, `uv run ruff check`, `uv run ruff format --check`, `uv run pytest` (`training/`에서) |
| 문서 | `npx markdownlint-cli2 "docs/**/*.md"` |
| 배포 | `docker compose -f deploy/docker-compose.yml config -q`, Docker가 있는 환경에서는 `up` 뒤 상태 확인 |

[OPS] 정책(P1~P10)은 `packages/policy`의 단위 테스트로 지킨다. 특히 결정 게이트, 세션 잠금, 경계 검사, 비밀값 검사는 막아야 할 예를 테스트로 남긴다.

## 5. 처음 버전의 범위

처음 버전은 일 한 건이 끝까지 도는 것을 목표로 한다. 아래는 목표 흐름이며, 현재 운영 서버의 쓰기 가능 범위는 2절을 따른다.

1. 사람이 프로젝트 채팅에 요청하면 Coordinator가 스레드를 연다.
2. Orchestrator가 이슈를 쓰고, 내장 Worker 루프로 worker 역할 하나(모델 하나)를 부른다.
3. Worker가 이슈 브랜치에 커밋하면 엔진이 검사해 푸시하고, Orchestrator가 확인한 뒤 PR을 연다.
4. 사람이 결정 카드에서 병합을 고르면 엔진이 head를 고정해 병합한다.
5. Coordinator가 결과를 요약한다.

기본 explore 역할과 게시판 칸반은 이미 제공한다. search와 demo tester 역할, 바깥 에이전트 연결과 로컬 Coordinator 학습은 후속 범위다. 병합 검토의
diff 줄 댓글은 내부에만 저장하며 Git 호스트에는 올리지 않는다.
