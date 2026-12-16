# Local GitHub App Setup Guide

Brick 2 connects owned DeployForge projects to public or private GitHub repositories using a dedicated **GitHub App** with read-only permissions.

## 1. Create a GitHub App

1. Open GitHub → **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Fill in the core fields:
   - **GitHub App name**: e.g. `DeployForge-Local-<your-handle>`
   - **Homepage URL**: `http://localhost:8081`
   - **Callback URL**:
     ```text
     http://localhost:8081/api/v1/integrations/github/callback
     ```
   - **Request user authorization (OAuth) during installation**: Recommended (or authorize directly from DeployForge).
   - **Expire user authorization tokens**: Supported (DeployForge automatically encrypts and uses refresh tokens when enabled).
   - **Webhook**: Uncheck **Active** for local development.
3. Under **Repository permissions**, grant **Read-only** access ONLY to:
   - **Contents**: `Read-only`
   - **Metadata**: `Read-only` (selected automatically)
4. Click **Create GitHub App**.

## 2. Generate Credentials and Private Key

1. On your GitHub App settings page, copy:
   - **App ID** → `GITHUB_APP_ID`
   - **Client ID** → `GITHUB_CLIENT_ID`
2. Click **Generate a new client secret** and copy it → `GITHUB_CLIENT_SECRET`.
3. Under **Private keys**, click **Generate a private key** to download the `.pem` file.
4. Save that private key on your Windows host at:
   ```text
   .local-secrets/github-app.pem
   ```
   Compose mounts this host file read-only into the API container at `/run/secrets/deployforge-github-app.pem`.

## 3. Configure `.env.dev`

Ensure `.env.dev` (git-ignored) contains:

```dotenv
APP_ORIGIN=http://localhost:8081,http://127.0.0.1:8081
GITHUB_APP_ID=<your-app-id>
GITHUB_CLIENT_ID=<your-client-id>
GITHUB_CLIENT_SECRET=<your-client-secret>
GITHUB_CALLBACK_URL=http://localhost:8081/api/v1/integrations/github/callback
GITHUB_PRIVATE_KEY_PATH=/run/secrets/deployforge-github-app.pem
```

And ensure `APP_ENCRYPTION_KEY` is populated (generated automatically by `scripts/setup/dev.ps1` as a 64-character hex string representing 32 bytes for AES-256-GCM).

## 4. Install the App and Test on `localhost`

1. On your GitHub App page, click **Install App** and choose the personal account or organization repositories you want DeployForge to access.
2. Start or rebuild the dev stack:
   ```powershell
   docker compose --env-file .env.dev -f compose.dev.yaml up --build -d
   ```
3. Open `http://localhost:8081` (use `localhost` consistently for the GitHub OAuth flow), sign in, open a project, and click **Connect GitHub**.
