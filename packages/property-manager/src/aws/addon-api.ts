/**
 * §6.20 (TSK-516): binds the AWS add-on host's calls to the AWS SDK. ECS for the service and task definition, EFS for
 * the add-on's access point, Cloud Map for its name in the factory's private namespace. Every call has the SDK timeout.
 */
import {
  CreateServiceCommand,
  DeleteServiceCommand,
  DescribeServicesCommand,
  DescribeTaskDefinitionCommand,
  ECSClient,
  RegisterTaskDefinitionCommand,
  UpdateServiceCommand,
} from '@aws-sdk/client-ecs';
import { CreateAccessPointCommand, DeleteAccessPointCommand, DescribeAccessPointsCommand, EFSClient } from '@aws-sdk/client-efs';
import {
  CreateServiceCommand as CreateRegistryCommand,
  DeleteServiceCommand as DeleteRegistryCommand,
  ListServicesCommand as ListRegistriesCommand,
  ServiceDiscoveryClient,
} from '@aws-sdk/client-servicediscovery';
import type { EcsAddonApi } from '../addon-host-ecs.js';
import { AWS_SDK_TIMEOUT_MS, sendWithSdkTimeout } from './sdk-timeout.js';

const TAG = 'factory.addon';

export function awsAddonApi(region?: string, timeoutMs = AWS_SDK_TIMEOUT_MS): EcsAddonApi {
  const ecs = new ECSClient(region ? { region } : {});
  const efs = new EFSClient(region ? { region } : {});
  const sd = new ServiceDiscoveryClient(region ? { region } : {});
  const send = <T>(label: string, client: { send: (c: any, o: any) => Promise<T> }, command: unknown) =>
    sendWithSdkTimeout(label, (abortSignal) => client.send(command, { abortSignal }), timeoutMs);

  return {
    async findAccessPoint(fileSystemId, name) {
      let token: string | undefined;
      do {
        const out: any = await send('EFS DescribeAccessPoints', efs as any, new DescribeAccessPointsCommand({ FileSystemId: fileSystemId, NextToken: token }));
        for (const ap of out.AccessPoints ?? []) {
          if (ap.LifeCycleState !== 'deleting' && ap.LifeCycleState !== 'deleted' && (ap.Tags ?? []).some((t: any) => t.Key === TAG && t.Value === name)) {
            return { id: String(ap.AccessPointId), arn: String(ap.AccessPointArn) };
          }
        }
        token = out.NextToken;
      } while (token);
      return undefined;
    },
    async createAccessPoint({ fileSystemId, name, path, uid, gid }) {
      const out: any = await send(
        'EFS CreateAccessPoint',
        efs as any,
        new CreateAccessPointCommand({
          FileSystemId: fileSystemId,
          PosixUser: { Uid: uid, Gid: gid },
          RootDirectory: { Path: path, CreationInfo: { OwnerUid: uid, OwnerGid: gid, Permissions: '0750' } },
          Tags: [
            { Key: TAG, Value: name },
            // The landing zone lets the control plane delete only access points that carry their file system's id.
            { Key: 'factory.addon-fs', Value: fileSystemId },
            { Key: 'Name', Value: `factory-addon-${name}` },
          ],
        }),
      );
      return { id: String(out.AccessPointId), arn: String(out.AccessPointArn) };
    },
    async deleteAccessPoint(id) {
      await send('EFS DeleteAccessPoint', efs as any, new DeleteAccessPointCommand({ AccessPointId: id }));
    },
    async findRegistry(namespaceId, serviceName) {
      let token: string | undefined;
      do {
        const out: any = await send(
          'Cloud Map ListServices',
          sd as any,
          new ListRegistriesCommand({ Filters: [{ Name: 'NAMESPACE_ID', Values: [namespaceId], Condition: 'EQ' }], NextToken: token }),
        );
        const hit = (out.Services ?? []).find((s: any) => s.Name === serviceName);
        if (hit) return { id: String(hit.Id), arn: String(hit.Arn) };
        token = out.NextToken;
      } while (token);
      return undefined;
    },
    async createRegistry(namespaceId, serviceName) {
      const out: any = await send(
        'Cloud Map CreateService',
        sd as any,
        new CreateRegistryCommand({
          Name: serviceName,
          NamespaceId: namespaceId,
          DnsConfig: { RoutingPolicy: 'MULTIVALUE', DnsRecords: [{ Type: 'A', TTL: 10 }] },
          HealthCheckCustomConfig: { FailureThreshold: 1 },
          Tags: [{ Key: TAG, Value: serviceName }],
        }),
      );
      return { id: String(out.Service?.Id), arn: String(out.Service?.Arn) };
    },
    async deleteRegistry(id) {
      await send('Cloud Map DeleteService', sd as any, new DeleteRegistryCommand({ Id: id }));
    },
    async registerTaskDefinition(input) {
      const out: any = await send('ECS RegisterTaskDefinition', ecs as any, new RegisterTaskDefinitionCommand(input as any));
      return { arn: String(out.taskDefinition?.taskDefinitionArn) };
    },
    async describeService(cluster, service) {
      const out: any = await send('ECS DescribeServices', ecs as any, new DescribeServicesCommand({ cluster, services: [service] }));
      const s = out.services?.[0];
      if (!s) return undefined;
      let port: number | undefined;
      if (s.taskDefinition && s.status !== 'INACTIVE') {
        const td: any = await send('ECS DescribeTaskDefinition', ecs as any, new DescribeTaskDefinitionCommand({ taskDefinition: s.taskDefinition }));
        port = td.taskDefinition?.containerDefinitions?.[0]?.portMappings?.[0]?.containerPort;
      }
      return { status: String(s.status), taskDefinition: s.taskDefinition, running: Number(s.runningCount ?? 0), desired: Number(s.desiredCount ?? 0), port };
    },
    async createService(input) {
      await send('ECS CreateService', ecs as any, new CreateServiceCommand(input as any));
    },
    async updateService(input) {
      await send('ECS UpdateService', ecs as any, new UpdateServiceCommand(input as any));
    },
    async deleteService(cluster, service) {
      await send('ECS DeleteService', ecs as any, new DeleteServiceCommand({ cluster, service, force: true }));
    },
  };
}
