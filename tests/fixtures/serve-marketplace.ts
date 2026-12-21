import { createServer } from 'node:http';
import type { IApiStore } from '@koralabs/kora-labs-common';
import App from '../../app';
import { datumWith, marketplaceFixture } from './marketplace';

const host = '127.0.0.1';
const port = 3141;
const artwork = '/fixture-artwork.svg';
const { store } = marketplaceFixture(await datumWith(), `http://${host}:${port}${artwork}`);
const api = await new App({ disableOgmios: true }).initialize();
const express = api.getServer();
express.set('registry', { handlesStore: function () { return store as unknown as IApiStore; } });

createServer((req, res) => {
    const path = req.url?.split('?')[0];
    if (req.method === 'GET' && path === '/marketplace/listings') return express(req, res);
    if (req.method === 'GET' && path === artwork) {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
        return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#2563eb"/><circle cx="60" cy="40" r="24" fill="white"/></svg>');
    }
    res.writeHead(404).end();
}).listen(port, host);
