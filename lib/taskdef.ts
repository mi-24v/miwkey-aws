import {ApplicationLoadBalancedTaskImageOptions} from "aws-cdk-lib/aws-ecs-patterns";
import {ContainerDefinitionOptions, ContainerImage, LogDriver, MountPoint} from "aws-cdk-lib/aws-ecs";
import {RetentionDays} from "aws-cdk-lib/aws-logs";


const misskeyImage = "ghcr.io/mi-24v/misskey@sha256:cb63ef140ffca4529b56063b79b3dcd7e9dfb53909c2f8409a611edf513a761e"
const environmentVariables = {
    NODE_EXTRA_CA_CERTS: "/misskey/.config/ap-northeast-1-bundle.pem"
}

export function miwkeyMainTaskDefinition(): ApplicationLoadBalancedTaskImageOptions {
    return {
        image: ContainerImage.fromRegistry(misskeyImage),
        command: ["npm", "run", "start"],
        containerPort: 8080,
        enableLogging: true,
        environment: environmentVariables,
        logDriver: LogDriver.awsLogs({
            streamPrefix: "miwkey",
            logRetention: RetentionDays.SIX_MONTHS
        })
    }
}

export function miwkeyMigrationTaskDefinition(): ContainerDefinitionOptions {
    return {
        image: ContainerImage.fromRegistry(misskeyImage),
        command: ["npm", "run", "migrate"],
        environment: environmentVariables,
        essential: false,
        logging: LogDriver.awsLogs({
            streamPrefix: "miwkey",
            logRetention: RetentionDays.INFINITE
        }),
        memoryReservationMiB: 512,
        workingDirectory: "/misskey"
    }
}

export function miwkeyConfigMountPoint(volumeName: string): MountPoint{
    return {
        containerPath: "/misskey/.config",
        readOnly: true,
        sourceVolume: volumeName
    }
}
