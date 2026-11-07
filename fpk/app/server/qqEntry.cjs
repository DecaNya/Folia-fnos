// QQ 音乐 API 的启动包装：这个包在 require 的时候自己 app.listen(port)，不带 host，
// 默认会监听所有网卡。这里在 require 之前把没有 host 的 listen 统一改成只绑回环地址。
'use strict';

const net = require('node:net');

const originalListen = net.Server.prototype.listen;

net.Server.prototype.listen = function patchedListen(...args) {
    if (typeof args[0] === 'number') {
        const [port, host, ...rest] = args;
        if (host === undefined) return originalListen.call(this, port, '127.0.0.1', ...rest);
        return originalListen.apply(this, args);
    }
    if (args[0] && typeof args[0] === 'object' && typeof args[0].port === 'number' && !args[0].host) {
        return originalListen.call(this, { ...args[0], host: '127.0.0.1' }, ...args.slice(1));
    }
    return originalListen.apply(this, args);
};

require('@yakult-green-tea/qq-music-api');
