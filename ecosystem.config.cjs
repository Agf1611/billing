module.exports = {
  apps: [{
    name: 'billing-rtrw',
    script: 'app-customer.js',
    cwd: __dirname,
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    restart_delay: 3000,
    max_memory_restart: '900M',
    time: true,
    env: {
      NODE_ENV: 'production'
    }
  }]
};
