// pm2 process file — audited 24 Aug 2026.
// CHANGES from the audit:
//  - meridian-hunter REMOVED: it was a one-shot CLI script; pm2 relaunched it
//    every 5s forever (the real cause of the load-10 meltdown). The UI server
//    already runs the identical scan internally every 15 minutes.
//  - max_memory_restart + node heap caps: OOM now recycles one process instead
//    of freezing the whole box.
//  - min_uptime + exponential backoff: a crash loop can no longer burn CPU.
module.exports = {
  apps: [
    {
      name: 'meridian-ui',
      script: 'dist/server.js',
      env: { HOST: '0.0.0.0' },          // Tailscale-only via firewall
      max_memory_restart: '500M',
      node_args: '--max-old-space-size=384',
      min_uptime: '60s',
      max_restarts: 10,
      exp_backoff_restart_delay: 5000,
    },
    {
      name: 'meridian-huntloop',
      script: 'dist/huntloop.js',
      env: { HUNT_STEPS: '40' },         // 40 x 15 markets / 20 min on 2GB
      max_memory_restart: '800M',
      node_args: '--max-old-space-size=640',
      min_uptime: '60s',
      max_restarts: 10,
      exp_backoff_restart_delay: 10000,
    },
  ],
};
