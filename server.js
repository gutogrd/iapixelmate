import { loadConfig } from './config.js';
import { createStorage } from './storage.js';
import { createApp } from './app.js';

const config = loadConfig();
const storage = createStorage();
const { server } = createApp({ config, storage });

server.listen(config.port, config.host, () => console.log(
  'IA Pixelmate ouvindo em ' + config.host + ':' + server.address().port
  + ' (armazenamento: ' + storage.kind + ', login: ' + config.authMode + ')'));
