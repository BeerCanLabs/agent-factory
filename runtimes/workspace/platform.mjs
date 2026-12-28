/**
 * RT10: a workspace never holds a real key. Some platforms answer any program in a container with the container's own
 * identity, so there a workspace runs only when its commands have a network of their own.
 */
import net from 'node:net';

const IDENTITY_SERVERS = [{ host: '169.254.169.254', port: 80 }, { host: 'metadata.google.internal', port: 80 }, { host: 'fd00:ec2::254', port: 80 }];
/** What Google Cloud sets in every container it runs. */
const GOOGLE_NAMES = ['K_SERVICE', 'CLOUD_RUN_JOB', 'CLOUD_RUN_EXECUTION', 'CLOUD_RUN_WORKER_POOL'];

const answers = ({ host, port }) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (yes) => { socket.destroy(); resolve(yes); };
    socket.setTimeout(2000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });

/** Why commands may not share this container's network, or undefined when they may. */
export async function sharedNetworkProblem({ env = process.env, servers = IDENTITY_SERVERS } = {}) {
  if (GOOGLE_NAMES.some((name) => env[name] !== undefined)) return 'this platform gives every program in a container the container\u2019s identity, and it did not let the commands have a network of their own';
  if ((await Promise.all(servers.map(answers))).some(Boolean)) return 'the platform\u2019s identity service can be reached from this container, and the commands could not be given a network of their own';
  return undefined;
}
