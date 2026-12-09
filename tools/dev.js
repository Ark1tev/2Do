// Arranque local para pruebas: node tools/dev.js  (PIN 1234, datos en ./data-dev)
const path = require('node:path');
process.env.CIERRE_PIN ||= '1234';
process.env.PORT ||= '5173';
process.env.COOKIE_SECURE ||= '0';
process.env.DATA_DIR ||= path.join(__dirname, '..', 'data-dev');
require('../server/server.js');
