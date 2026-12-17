const { createIotPlatform } = require('./server');

const args = new Set(process.argv.slice(2));
const enableSim = args.has('--with-sim') || process.env.WITH_SIM === '1';
const httpPort = Number(process.env.HTTP_PORT || 3000);
const mqttPort = Number(process.env.MQTT_PORT || 1883);

const platform = createIotPlatform({
  httpPort,
  mqttPort,
  enableSim
});

async function main() {
  const info = await platform.start();
  console.log('');
  console.log('============================================================');
  console.log('  ESP32 多端协同智能穿戴监控平台 v2.0 已就绪');
  console.log('============================================================');
  console.log(`  Web 监护大屏 (本机): http://localhost:${info.httpPort}`);
  console.log(`  MQTT 接入端口:       ${info.mqttPort}`);
  if (info.lanIps.length > 0) {
    console.log('  局域网 / 手机热点 IP（手表配网与真机测试可填以下地址）:');
    for (const item of info.lanIps) {
      console.log(`    - [${item.iface}] http://${item.address}:${info.httpPort}  (MQTT: ${item.address}:${info.mqttPort})`);
    }
  }
  console.log(`  内置四端仿真器:      ${enableSim ? '已开启 (--with-sim)' : '未开启'}`);
  console.log('============================================================');
  console.log('');
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[SYS] 收到 ${signal}，正在保存数据并优雅退出...`);
  try {
    await platform.stop();
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch((err) => {
  console.error('[SYS] 启动失败:', err);
  process.exit(1);
});
