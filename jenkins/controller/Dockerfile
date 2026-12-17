FROM jenkins/jenkins:2.580.3-lts-jdk25

USER root
COPY jenkins/controller/plugins.txt /usr/share/jenkins/ref/plugins.txt
RUN jenkins-plugin-cli --plugin-file /usr/share/jenkins/ref/plugins.txt

COPY jenkins/controller/pipelines/application-build.groovy /usr/share/jenkins/ref/pipelines/application-build.groovy
COPY jenkins/controller/pipelines/platform-release.groovy /usr/share/jenkins/ref/pipelines/platform-release.groovy
COPY jenkins/controller/jenkins.yaml /usr/share/jenkins/ref/casc_configs/jenkins.yaml

RUN chown -R jenkins:jenkins /usr/share/jenkins/ref/pipelines /usr/share/jenkins/ref/casc_configs

ENV JAVA_OPTS="-Djenkins.install.runSetupWizard=false -Dcasc.jenkins.config=/usr/share/jenkins/ref/casc_configs/jenkins.yaml -Xms256m -Xmx768m" \
    CASC_JENKINS_CONFIG="/usr/share/jenkins/ref/casc_configs/jenkins.yaml" \
    PLUGINS_FORCE_UPGRADE="true" \
    TRY_UPGRADE_IF_NO_MARKER="true"

USER jenkins
