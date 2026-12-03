/** Leave a bound Unix socket behind when the test forcibly terminates this fixture. */
import { createServer } from 'node:net';

const server = createServer();
server.listen(process.argv[2], () => process.stdout.write('ready\n'));
