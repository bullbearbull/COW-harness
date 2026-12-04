# COW-harness

> [!WARNING]
> **공개 전 개발 버전입니다. 사용, 복제, 수정, 재배포를 허락하지 않습니다.**
> Pre-release. No license is granted. You may not use, copy, modify, or redistribute this repository.

Coordinator, Orchestrator, Worker 세 계층으로 된 에이전트 하네스입니다. 지금은 설계 단계이며, 실행할 수 있는 코드는 아직 없습니다.

## 이용 제한

- 이 저장소는 개발 과정을 보여 주려고 공개해 둔 것입니다. 오픈소스 라이선스를 붙이지 않았으므로 모든 권리는 저작자에게 있습니다([LICENSE](LICENSE)).
- GitHub 이용약관이 허용하는 GitHub 안에서의 보기와 포크 말고는, 이 저장소의 코드와 문서를 사용, 복제, 수정, 배포할 수 없습니다.
- 보안 검토를 마치지 않았습니다. 실제 저장소, 비밀값, 개인 데이터와 함께 실행하지 마십시오.
- 어떤 보증도 없이 있는 그대로 둡니다.
- 지금은 이슈, PR 같은 외부 기여를 받지 않습니다.
- 정식 라이선스는 공개판을 낼 때 정합니다.

## Notice

- This repository is public for transparency only. It is pre-release and under active design.
- No license is granted, and all rights are reserved (see [LICENSE](LICENSE)). Apart from viewing and forking on GitHub as allowed by the GitHub Terms of Service, you may not use, copy, modify, or distribute any part of it.
- It has not been security-reviewed. Do not run it against real repositories, credentials, or personal data.
- It is provided "as is", without warranty of any kind.
- External contributions (issues, pull requests) are not accepted at this time.
- A license will be chosen for the first public release.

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
