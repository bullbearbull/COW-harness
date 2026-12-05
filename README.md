# COW-harness

> [!WARNING]
> **공개 전 개발 버전입니다. 사용, 복제, 수정, 재배포를 허락하지 않습니다.**
> Pre-release. No license is granted. You may not use, copy, modify, or redistribute this repository.

Coordinator, Orchestrator, Worker 세 계층으로 된 에이전트 하네스입니다. 서버·러너·웹의 개발용 구현이 있으며, 아직 공개판이 아닙니다.

## 이용 제한

- 이 저장소는 개발 과정을 보여 주려고 공개해 둔 것입니다. 오픈소스 라이선스를 붙이지 않았으므로 모든 권리는 저작자에게 있습니다([LICENSE](LICENSE)).
- GitHub 이용약관이 허용하는 GitHub 안에서의 보기와 포크 말고는, 이 저장소의 코드와 문서를 사용, 복제, 수정, 배포할 수 없습니다.
- 보안 검토를 마치지 않았습니다. 실제 저장소, 비밀값, 개인 데이터와 함께 실행하지 마십시오.
- 어떤 보증도 없이 있는 그대로 둡니다.
- 지금은 이슈, PR 같은 외부 기여를 받지 않습니다.
- 정식 라이선스는 공개판을 낼 때 정합니다.

## Notice

- This repository is public for transparency only. It is pre-release and under active development.
- No license is granted, and all rights are reserved (see [LICENSE](LICENSE)). Apart from viewing and forking on GitHub as allowed by the GitHub Terms of Service, you may not use, copy, modify, or distribute any part of it.
- It has not been security-reviewed. Do not run it against real repositories, credentials, or personal data.
- It is provided "as is", without warranty of any kind.
- External contributions (issues, pull requests) are not accepted at this time.
- A license will be chosen for the first public release.

## 로컬 시작 (Docker 없이)

아래는 저작자 승인 범위에서 합성 데이터로 실행하는 로컬 개발용 예시입니다. Node.js 24 이상과 pnpm 12.14.0, 그리고 루프백 주소에서 실행 중인 로컬 모델 서버를 사용합니다. 실제 저장소나 공급자 키는 연결하지 마세요.

저장소 루트에서 의존성을 설치하고 웹 UI를 빌드합니다.

```sh
pnpm install --frozen-lockfile
pnpm --filter @cow-harness/web build
```

첫 터미널에서 Runner를 시작합니다. 예시 토큰은 로컬 테스트 전용입니다.

```sh
COW_RUNNER_ROOT="$(mktemp -d)" \
COW_RUNNER_TOKEN=example-local-runner-control \
COW_RUNNER_READ_TOKEN=example-local-runner-read \
pnpm --filter @cow-harness/server exec node --import tsx ../runner/src/main.ts
```

두 번째 터미널에서 서버를 시작합니다. 예시는 Ollama가 기본 포트에서 실행 중인 경우입니다. `YOUR_LOCAL_MODEL`을 로컬에 설치한 모델 이름으로 바꾸세요. 모델 API 키는 필요하지 않습니다.

```sh
COW_OWNER_TOKEN=example-local-owner-token \
COW_DATABASE=:memory: \
COW_MODELS='{"local":{"adapter":"ollama","modelId":"YOUR_LOCAL_MODEL"}}' \
COW_COORDINATOR_MODEL=local \
COW_RUNNER_URL=http://127.0.0.1:8788 \
COW_RUNNER_READ_TOKEN=example-local-runner-read \
pnpm --filter @cow-harness/server start
```

브라우저에서 <http://127.0.0.1:8787>을 열고 API 주소는 비워 둡니다. API 토큰에 위 `COW_OWNER_TOKEN` 값을 입력한 뒤 **Find projects**를 누릅니다. 접근 가능한 프로젝트가 하나면 ID가 자동으로 입력됩니다. 여러 개면 목록에서 고르고, 목록을 불러올 수 없다면 서버 시작 로그의 프로젝트 ID를 직접 입력합니다. **Connect**를 누르면 Setup 또는 작업 화면으로 넘어갑니다.

이 예시는 서버를 다시 시작하면 데이터가 사라집니다. 기본 서버는 Coordinator 시작 모델로 읽기 전용 `explore` 역할을 등록합니다.
기존 역할 설정은 유지되며, Models에서 프로젝트별 모델 배정을 바꿀 수 있습니다.
`explore`로 저장소를 읽으려면 Runner 연결이 필요합니다.
쓰기용 `worker`는 기본 등록하지 않으며, `search` 역할은 웹 도구가 생기면 추가합니다. 나머지 환경 변수는 [환경 변수 표](docs/design/09-environment.md)를 참고하세요.

## 운영 설정

- [환경 변수 표](docs/design/09-environment.md): 앱별 기본값·필수 여부,
  Compose 덮어쓰기, 공급자 키와 수동 진단 설정.
- [배포 안내](deploy/README.md): 서버·러너의 네트워크, 자격증명과 작업공간 구성.
- [구독 플랜 안내](docs/design/08-model-adapters.md#구독-플랜-사용-시-주의):
  공급자가 허용한 사용 방식인지 확인하고 약관 준수는 사용자가 책임집니다.

## 개발 흐름 검증

- `pnpm --filter @cow-harness/server test tests/http-flow.test.ts`: HTTP 사용 흐름을
  스크립트 모델·내장 읽기 Worker·임시 로컬 Git 호스트로 확인합니다. 실제 네트워크는 쓰지 않습니다.
- 쓰기 Worker가 만든 브랜치의 검증 및 발행은 이 테스트 범위가 아닙니다. PR 열기·승인·병합은
  별도로 준비한 로컬 브랜치로 확인합니다.
- 수동 모델 스모크는 기본 검사나 CI에서 실행하지 않습니다. 호출 비용과 공급자 약관을 확인한 뒤,
  별도 테스트 자격을 해당 환경 변수에만 설정하고 `COW_SMOKE_RUN=1`로 직접 실행합니다.
  실제 저장소는 연결하지 않으며 응답과 자격 값도 출력하지 않습니다.

```sh
COW_SMOKE_RUN=1 COW_SMOKE_MODEL='{"adapter":"anthropic","modelId":"YOUR_TEST_MODEL"}' \
  pnpm --filter @cow-harness/server exec node --import tsx src/flow-smoke-cli.ts
```

## 모델 API 키와 신뢰할 수 있는 주소

모델마다 `COW_MODELS`의 `apiKeyEnv`에 서버 환경 변수 **이름**을 지정합니다.
키 값은 서버 환경에만 두세요. 기본 공급자 키는 프리셋이 정한 HTTPS
origin(스킴, 호스트, 포트)에만 기본으로 전송됩니다. 예를 들어
`ANTHROPIC_API_KEY`의 기본 origin은 `https://api.anthropic.com`입니다.
다른 HTTPS 주소를 쓰려면 서버 환경의 `COW_PROVIDER_KEY_ORIGINS`에
**해당 키 변수 이름별로** 신뢰하는 origin을 추가한 뒤 서버를 다시 시작하세요.

```dotenv
COW_PROVIDER_KEY_ORIGINS='{"CUSTOM_MODEL_API_KEY":["https://models.example.test:8443"]}'
```

위 목록에는 경로, 쿼리, 인증 정보, 와일드카드를 넣지 않습니다.
예시의 주소를 쓴다면 `baseURL`에는 API 경로까지 포함한
`https://models.example.test:8443/v1`을 넣고, `apiKeyEnv`는
`CUSTOM_MODEL_API_KEY`로 지정합니다. 같은 호스트라도 스킴이나 포트가 다르면
별도 origin입니다. 잘못된 설정은 키 값을 출력하지 않고 요청 전에 거부됩니다.

- 주소 우선순위: 모델의 `baseURL`, 레거시 Anthropic 설정에 한해
  `ANTHROPIC_BASE_URL`, 그다음 프리셋 기본 주소입니다. 명시한 주소가
  있어도 키 전송 권한이 자동으로 추가되지는 않습니다.
- StepFun Step Plan, MiniMax M Plan, Qwen Token Plan, Z.AI Coding Plan과
  고정 종량제 프리셋은 기존 공식 API 주소와 전용 키 변수만 씁니다.
  추가 origin 목록으로 고정 프리셋을 변경할 수 없습니다.
- Ollama, llama.cpp, vLLM, LM Studio, MLX 및 SGLang으로 명시한 로컬
  서빙은 키 없이 기존대로 사용할 수 있습니다. 키를 쓰는 경우 전용 로컬
  키를 사용하세요. 기본 origin이 아닌 로컬 주소는 해당 키 변수에 승인해야
  합니다. 예를 들어 LAN에서 `LAN_MODEL_KEY`와
  `https://models.lan.example.test/v1`을 쓰면 승인 목록의
  `LAN_MODEL_KEY`에 `https://models.lan.example.test`를 추가하세요.
  사설·루프백·링크 로컬 IP 리터럴과 명시적 로컬 호스트 이름에는 알려진
  원격 공급자 키를 보내지 않습니다. 평문 HTTP 키 전송은 루프백에서만
  허용하며, LAN에서 키를 쓸 때는 HTTPS가 필요합니다.
- 인증 요청은 리디렉션을 따라가지 않습니다. 이 검사는 URL 기반입니다.
  승인된 호스트의 DNS 결과나 실제 접속 IP를 검사하지 않으므로 IP 기반
  접근 제한이 필요하면 서버 네트워크에서 별도로 적용해야 합니다.
