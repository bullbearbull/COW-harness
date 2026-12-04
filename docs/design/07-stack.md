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
| 도구 공개 | `@modelcontextprotocol/sdk` | 게시판 도구를 MCP로 연다(05) |
| 화면 | React, Vite | |
| 검사 | Biome(린트, 포맷), `tsc`, Vitest | |
| 학습 도구 | Python 3.12 이상, uv, ruff, pytest | 학습 생태계가 Python이다. 학습 라이브러리는 학습을 시작할 때 고른다 |
| 배포 | Docker Compose | 2절 |

엔진과 화면이 의존하는 라이브러리는 모두 MIT 또는 Apache-2.0 라이선스다. [OPS] 실행 때 쓰는 의존성은 허용형 라이선스 여덟 가지(MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, BlueOak-1.0.0, CC0-1.0)만 받는다. 개발 도구에만 쓰고 배포물에 들어가지 않는 의존성은 MPL-2.0도 받는다(예: Vitest가 쓰는 Vite의 lightningcss). 둘 다 확인 명령에서 검사한다. [OPS] 정확한 버전은 첫 코드 PR에서 잠금 파일로 고정한다.

다음 버전의 바깥 에이전트(Claude Code, Codex 등)와 그 ACP 어댑터의 라이선스는 04의 8.1절에 적었다.

## 2. 배포

```yaml
# deploy/docker-compose.yml (윤곽)
services:
  server:            # 엔진 + 게시판 API + 화면. 모델 호출과 Worker 루프도 여기서 돈다
    ports: ["8080:8080"]
    volumes:
      - data:/data               # SQLite, 이벤트 기록, 첨부 파일, 엔진 전용 git 저장소
      - workspaces:/workspaces   # git worktree (러너와 함께 쓴다)
    env_file: .env               # 모델 API 키, 저장소 호스트 토큰
  runner:            # Worker 도구를 작업 공간 안에서 실행한다. git, 셸 도구, 브라우저(demo tester용)가 들어 있다
    volumes:
      - workspaces:/workspaces
    # 비밀값 파일(env_file)이 없다. 네트워크는 기본으로 닫는다(04의 7절)
  llm:               # 선택. OpenAI 호환 로컬 모델 서버
    profiles: ["local-llm"]
volumes:
  data: {}
  workspaces: {}
```

- `docker compose up`으로 `server`와 `runner`가 뜬다. 로컬 모델을 쓸 때는 `docker compose --profile local-llm up`이다.
- 브랜치 푸시는 `server`가 한다. 공유 볼륨의 worktree에서 커밋을 `data` 볼륨의 엔진 전용 저장소로 가져와, 검사한 뒤 프로젝트 설정의 저장소 주소로 훅을 끈 채 푸시한다. Worker가 바꿀 수 있는 git 설정과 원격 주소는 쓰지 않는다. 그래서 저장소 호스트 토큰은 `server`에만 있다(04의 7절).
- `.env`는 git에서 뺀다. 예시 파일(`.env.example`)만 저장소에 둔다. 모델 키와 저장소 호스트 토큰이 모두 `server`에만 있으므로 `runner`용 비밀값 파일은 없다.
- 처음 실행하면 화면이 설정 단계를 보여 준다. 사람 계정, 저장소 연결, 모델 공급자, 역할별 모델 배정을 정한다.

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

처음 버전은 일 한 건이 끝까지 도는 것을 목표로 한다.

1. 사람이 프로젝트 채팅에 요청하면 Coordinator가 스레드를 연다.
2. Orchestrator가 이슈를 쓰고, 내장 Worker 루프로 worker 역할 하나(모델 하나)를 부른다.
3. Worker가 이슈 브랜치에 커밋하면 엔진이 검사해 푸시하고, Orchestrator가 확인한 뒤 PR을 연다.
4. 사람이 결정 카드에서 병합을 고르면 엔진이 head를 고정해 병합한다.
5. Coordinator가 결과를 요약한다.

explore 역할은 그다음에, search와 demo tester는 그 뒤에 더한다. 게시판 화면의 칸반, 바깥 에이전트 연결, diff 줄 댓글, 로컬 Coordinator 학습도 그다음이다.
