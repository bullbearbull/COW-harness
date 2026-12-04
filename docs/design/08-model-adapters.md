# 모델 공급자 어댑터

모델 카탈로그는 역할에 배정하는 이름과 공급자 모델 id를 구분한다. 어댑터는 사용하는 프로토콜, 기본 API 주소, 인증에 필요한 환경 변수 이름, 지원 기능을 정한다. 모든 로컬 어댑터는 OpenAI 호환 Chat Completions를 사용하고 Anthropic 어댑터는 Messages API를 사용한다. 일반 `openai-compatible` 어댑터는 서버마다 달라지는 기능을 기본으로 가정하지 않는다. 모델 목록 API는 주소와 경로를 조합해 `data[].id`를 읽으며, Anthropic은 [공식 모델 목록 API](https://platform.claude.com/docs/en/api/models/list)의 버전 헤더를 사용한다.

## 로컬 서버

주소는 엔진이 접속하는 기본 주소다. 도구 사용, JSON 스키마, 추론 단계 지원은 서버 버전, 선택한 모델과 템플릿에 따라 달라진다.

| 어댑터 | 기본 `baseURL` | 생성 / 목록 경로 | 툴 호출과 켜는 법 | `reasoning_effort` | 구조화 출력 / 스트리밍 |
| --- | --- | --- | --- | --- | --- |
| Ollama (`ollama`) | `http://localhost:11434/v1` | `/v1/chat/completions` / `/v1/models` | 도구 호출 모델을 내려받고 요청에 `tools`를 보낸다. [도구 호출](https://docs.ollama.com/capabilities/tool-calling) | 지원. 가능한 값과 기본값은 모델의 `/api/show` 응답으로 확인한다. | 둘 다 지원. [호환 API](https://docs.ollama.com/api/openai-compatibility) |
| llama.cpp (`llamacpp`) | `http://localhost:9931/v1` | `/v1/chat/completions` / `/v1/models` | `--jinja`와 도구 호출에 맞는 템플릿을 사용한다. 필요하면 `--chat-template-file`로 지정한다. | 지원. 유효한 값은 템플릿마다 다르다. | 둘 다 지원. [서버 README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) |
| vLLM (`vllm`) | `http://localhost:8000/v1` | `/v1/chat/completions` / `/v1/models` | 자동 선택에는 `--enable-auto-tool-choice`, 모델에 맞는 `--tool-call-parser` 및 호환 템플릿을 사용한다. [도구 호출](https://docs.vllm.ai/en/latest/features/tool_calling/) | 지원. 모델과 템플릿에 따라 동작하며 `--reasoning-effort-map`으로 단계 이름을 바꿀 수 있다. [서버 옵션](https://docs.vllm.ai/en/latest/cli/serve/) | 둘 다 지원. [온라인 서빙](https://docs.vllm.ai/en/latest/serving/online_serving/), [구조화 출력](https://docs.vllm.ai/en/latest/features/structured_outputs/) |
| LM Studio (`lmstudio`) | `http://localhost:1234/v1` | `/v1/chat/completions` / `/v1/models` | 개발자 탭에서 서버를 시작하고 도구 호출이 가능한 모델에 `tools`를 전달한다. [도구 호출](https://lmstudio.ai/docs/developer/openai-compat/tools) | Chat Completions 공식 문서에는 명시되지 않아 기본으로 보내지 않는다. [Responses](https://lmstudio.ai/docs/developer/openai-compat/responses)의 `reasoning.effort`는 별개다. | 둘 다 지원. [Chat Completions](https://lmstudio.ai/docs/developer/openai-compat/chat-completions), [구조화 출력](https://lmstudio.ai/docs/developer/openai-compat/structured-output), [목록](https://lmstudio.ai/docs/developer/openai-compat/models) |
| MLX LM (`mlx`) | `http://localhost:8080/v1` | `/v1/chat/completions` / `/v1/models` | `mlx_lm.server`에 호환 모델을 올리고 `tools`를 전달한다. 토크나이저에 도구 호출 파서가 있어야 한다. [서버 구현](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/server.py) | API에서 문서화되지 않아 기본으로 보내지 않는다. | JSON 스키마는 문서화되지 않았다. 스트리밍은 지원한다. [서버 문서](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/SERVER.md) |

llama.cpp의 최신 공식 서버 기본 포트는 `9931`이다. 예전 빌드나 문서의 Docker 예시처럼 다른 포트로 띄운 서버는 `baseURL`을 직접 지정한다. 추론 단계를 지원하지 않는 특정 모델은 설정에서 `effort: false`로 끌 수 있다. LM Studio나 MLX LM의 Chat Completions 호환 경로에서는 공식 문서에 없는 옵션을 기본값으로 켜지 않는다. 로컬 서버에 접속하기 위해 인증 없는 포트를 외부에 공개할 필요는 없다.

## 설정과 비밀값

`COW_MODELS`의 항목에는 어댑터 id, 모델 id, 필요한 경우 API 주소와 환경 변수 **이름**만 둔다. 실제 값은 서버 시작 시 지정한 환경 변수에서 한 번 읽는다. 키는 DB나 저장소에 두지 않으며, 모델 목록이나 오류에도 싣지 않는다. 일반 OpenAI 호환 어댑터는 `baseURL`과 `apiKeyEnv`를 지정한다. 기본 로컬 서버는 키가 필요 없고, 인증을 켠 서버에는 `apiKeyEnv`를 추가할 수 있다.

```json
{
  "local-chat": { "adapter": "ollama", "modelId": "local-tool-model" },
  "hosted-chat": {
    "adapter": "openai-compatible",
    "modelId": "hosted-model",
    "baseURL": "https://models.example.test/v1",
    "apiKeyEnv": "HOSTED_MODEL_KEY"
  }
}
```

기존의 `provider` 및 `model` 방식과 키 없이 접속하는 로컬 설정은 유지한다. 다만 이전 설정의 인라인 `apiKey`는 더 이상 받지 않는다. 시작할 때 그 값을 표시하지 않고 `apiKeyEnv`로 옮기라는 오류를 낸다. Anthropic의 기본 변수 이름은 `ANTHROPIC_API_KEY`다.

지정한 변수 이름이 유효하지만 값이 비어 있으면 서버는 시작되고 해당
모델만 사용 불가로 표시된다. 설정 화면에는 환경 변수 이름과 유무만
나온다. 변수 값을 설정하고 서버를 다시 시작하기 전까지 그 모델의 생성,
스트리밍, 목록 조회는 네트워크에 나가기 전에 거절된다. 형식이 잘못된
모델 설정이나 금지된 변수 이름은 여전히 서버 시작을 막는다.

키를 보내는 모델 목록 조회와 생성 요청은 HTTPS 또는 루프백 HTTP만 허용한다. `apiKeyEnv`는 `COW_OWNER_TOKEN`이나 `COW_RUNNER_TOKEN` 등 서버 설정에 등록된 내부 비밀 변수 이름을 참조할 수 없다.

## 모델 화면

현재 방식은 Coordinator의 배정 모델에서 계산한다. 카탈로그에서 로컬
서빙으로 표시된 모델이면 ‘Coordinator 전용 소형 모델’, 그 외에는 ‘순수
하네스’다. 모델 화면에서 전환할 때는 각각 사용 가능한 로컬·일반 모델을
고르고 Coordinator 배정만 저장한다. 방식 자체를 따로 저장하지 않으며
Orchestrator와 Worker 배정은 바꾸지 않는다.

공급자 목록에는 로컬·종량제 어댑터를 표시한다. 화면의 로컬 주소는
프로토콜·호스트·포트만 표시하고 요청 경로와 인증 정보는 표시하지 않는다.
공급자·주소 변경은 서버의 `COW_MODELS`에서 하고, 자격 증명의 실제 값은
표시하거나 입력받지 않는다. 구독 플랜 연동은 제공하지 않는다.

## 검증 범위

`fixtures/providers/`의 JSON은 문서의 응답 형식을 본떠 만든 예시다. 테스트는 가짜 응답으로 텍스트 기록, 툴 호출과 결과가 오가는 한 바퀴, 추론 단계 필드 유무, 429 오류, 모델 목록을 확인한다. 실제 서버의 모델별 도구 품질, 추론 동작, 스트리밍 호환성과 인증 성공은 이 테스트로 확인하지 않는다. 실제 키를 쓰는 연결 확인은 추후 별도 명령으로 분리한다.
