# Runner service

The HTTP runner binds to the loopback address `127.0.0.1` by default. If a server must listen outside loopback, set `COW_RUNNER_ALLOW_PRIVATE_NETWORK=1` on the runner, then explicitly enable `allowPrivateNetwork` on each HTTP client. Plain HTTP sends the bearer token in cleartext: use this opt-in only on an isolated private container network, never on a public listener. The client also accepts HTTPS endpoints without the opt-in; the runner does not terminate TLS.

Workspace removal requires Linux process verification. If the runner cannot verify that the workspace's commands have stopped, the workspace is not removed.

The required `COW_RUNNER_TOKEN` grants the full runner API. A distinct, optional `COW_RUNNER_READ_TOKEN` grants only guarded reads that supply an exact detached commit. A blank read token disables that credential; it cannot be the same as the full token. Health remains public liveness and never includes token data.
