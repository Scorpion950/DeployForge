# DeployForge Architecture

Architecture decisions and diagrams will be added as the project is implemented.

## Planned components

- Application: the service being deployed.
- Docker: packages the application into a runnable container.
- Nginx: handles incoming web requests and forwards them to the application.
- Terraform: describes and provisions infrastructure.
- Jenkins: automates build and deployment steps.
- AWS: hosts the cloud resources.