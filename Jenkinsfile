pipeline {
    agent any

    stages {
        stage('Build and deploy') {
            steps {
                sh 'docker compose version'
                sh 'NGINX_PORT=80 docker compose up --build -d'
                sh 'docker compose ps'
            }
        }
    }
}
