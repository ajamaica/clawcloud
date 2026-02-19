# Contributing to ClawCloud

Thank you for your interest in contributing. This guide covers how to set up a development environment and submit changes.

## Development Setup

1. **Clone the repository:**

```bash
git clone https://github.com/your-org/ClawCloud.git
cd ClawCloud
```

2. **Configure environment:**

```bash
cd infrastructure
cp defaults.json.example defaults.json
# Fill in API keys and configuration values
```

3. **Run the backend locally:**

```bash
cd infrastructure/dashboard
npm install
node server.js
```

The Express server starts on port 9000. You will need a valid `defaults.json` for the server to initialize.

## Code Style

- **Backend (`infrastructure/dashboard/`):** Plain Node.js with no TypeScript. The only npm dependency is `express@4`. All other functionality (HMAC signing, HTTP requests) uses Node's built-in `crypto` and `fetch`. Keep it that way.

- **General:** Prefer small, focused functions. No classes where a plain function will do. Avoid adding dependencies unless strictly necessary.

## How to Contribute

1. Fork the repository
2. Create a feature branch from `main`:
   ```bash
   git checkout -b feature/your-feature-name
   ```
3. Make your changes and test them locally
4. Commit with a clear message describing what changed and why
5. Push to your fork and open a pull request against `main`

Keep pull requests focused on a single change. If you are fixing a bug and adding a feature, submit them as separate PRs.

## Areas for Contribution

- **New integrations** -- Add Composio service connectors or new messaging channel support
- **Backend API** -- Extend the Express server with new routes, improve proxy logic, add admin tooling endpoints
- **Documentation** -- Improve setup guides, add troubleshooting sections, document edge cases
- **Testing** -- Unit tests for the Express routes and proxy logic, end-to-end tests for the provisioning flow
- **Security** -- Audit the auth flow, proxy isolation, or container networking
- **DevOps** -- CI/CD pipeline, automated Docker builds, health monitoring

## Reporting Issues

Open a GitHub issue with:

- A clear description of the problem or suggestion
- Steps to reproduce (for bugs)
- Expected vs. actual behavior
- Your environment (OS, Node.js version, browser)

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
