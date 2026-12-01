// A https site on loopback that serves a body of the size in its path, and a client that GETs through a CONNECT tunnel: what the tests of a
// large response through the egress share. Not a test.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import path from "node:path";
import tls from "node:tls";

/** A https site on loopback serving a body of the size in the path, with a content-length. */
export async function bigSite(dir: string) {
	execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=fixture.test", "-addext", "subjectAltName=DNS:fixture.test", "-days", "1", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem")], { stdio: "ignore", timeout: 30_000 });
	const ca = fs.readFileSync(path.join(dir, "c.pem"));
	const site = https.createServer({ key: fs.readFileSync(path.join(dir, "k.pem")), cert: ca }, (req, res) => {
		const n = Number((req.url ?? "/0").slice(1));
		res.writeHead(200, { "content-length": n });
		let sent = 0;
		const chunk = Buffer.alloc(16384, 97);
		const pump = () => {
			while (sent < n) {
				const c = chunk.subarray(0, Math.min(chunk.length, n - sent));
				sent += c.length;
				if (!res.write(c)) return void res.once("drain", pump);
			}
			res.end();
		};
		pump();
	});
	site.on("tlsClientError", () => {});
	await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
	return { site, ca, port: (site.address() as net.AddressInfo).port };
}

/** GETs /<n> through a CONNECT tunnel made on `connect()`: the bytes of the body that arrived, and whether the response ended. */
export const through = (connect: () => net.Socket, port: number, ca: Buffer, n: number) =>
	new Promise<{ got: number; ended: boolean }>((resolve) => {
		const req = http.request({ createConnection: connect, method: "CONNECT", path: `fixture.test:${port}` });
		req.on("error", () => resolve({ got: 0, ended: false }));
		req.on("connect", (_res, socket) => {
			const s = tls.connect({ socket, servername: "fixture.test", ca }, () => {
				const r = http.request({ createConnection: () => s, path: `/${n}`, method: "GET", headers: { host: "fixture.test" } }, (hr) => {
					let got = 0;
					hr.on("data", (c) => (got += c.length));
					hr.on("end", () => (s.destroy(), resolve({ got, ended: true })));
					hr.on("aborted", () => resolve({ got, ended: false }));
				});
				r.on("error", () => resolve({ got: 0, ended: false }));
				r.end();
			});
			s.on("error", () => {});
		});
		req.end();
	});

/** The same client as a script for a guest: argv are the proxy port, the site's port and the sizes; the CA is in $CA. Prints `<n> <bytes> <END|ABORTED>`. */
export const GUEST_CLIENT = `
const http=require("http"),tls=require("tls"),fs=require("fs");
const [pp,sp,...sizes]=process.argv.slice(2);const ca=fs.readFileSync(process.env.CA);
const go=(n)=>new Promise((resolve)=>{
 const req=http.request({host:"127.0.0.1",port:Number(pp),method:"CONNECT",path:"fixture.test:"+sp});
 req.on("error",()=>resolve());
 req.on("connect",(res,socket)=>{const s=tls.connect({socket,servername:"fixture.test",ca},()=>{
  const r=http.request({createConnection:()=>s,path:"/"+n,method:"GET",headers:{host:"fixture.test"}},(hr)=>{let got=0;hr.on("data",c=>got+=c.length);hr.on("end",()=>{console.log(n,got,"END");s.destroy();resolve()});hr.on("aborted",()=>{console.log(n,got,"ABORTED");resolve()});});
  r.on("error",()=>resolve());r.end();});s.on("error",()=>{});});
 req.end();});
(async()=>{for(const n of sizes)await go(n);process.exit(0)})();
`;
