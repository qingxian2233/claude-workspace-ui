#!/usr/bin/env python3
"""Forward only the configured WireGuard peer to an existing local HTTP CONNECT proxy."""
import asyncio
import ipaddress
import os

listen_ip = ipaddress.ip_address(os.environ["WG_LISTEN_ADDRESS"])
client_ip = ipaddress.ip_address(os.environ["WG_CLIENT_ADDRESS"])
listen_port = int(os.environ.get("WG_RELAY_PORT", "18882"))
upstream_host = os.environ.get("UPSTREAM_PROXY_HOST", "127.0.0.1")
upstream_port = int(os.environ.get("UPSTREAM_PROXY_PORT", "18881"))
if listen_ip.version != 4 or client_ip.version != 4 or listen_ip == client_ip:
    raise SystemExit("WireGuard relay addresses must be distinct IPv4 addresses")
if not 1 <= listen_port <= 65535 or not 1 <= upstream_port <= 65535:
    raise SystemExit("relay ports must be between 1 and 65535")
try:
    upstream_ip = ipaddress.ip_address(upstream_host)
except ValueError as error:
    raise SystemExit("UPSTREAM_PROXY_HOST must be a loopback IP address") from error
if not upstream_ip.is_loopback:
    raise SystemExit("UPSTREAM_PROXY_HOST must be a loopback IP address")


async def handle(reader, writer):
    peer = writer.get_extra_info("peername")
    upstream_reader = upstream_writer = None
    tasks = []
    try:
        if not peer or ipaddress.ip_address(peer[0]) != client_ip:
            return
        upstream_reader, upstream_writer = await asyncio.wait_for(
            asyncio.open_connection(upstream_host, upstream_port), timeout=8)

        async def pump(source, destination):
            while chunk := await source.read(65536):
                destination.write(chunk)
                await destination.drain()

        tasks = [asyncio.create_task(pump(reader, upstream_writer)),
                 asyncio.create_task(pump(upstream_reader, writer))]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    except (OSError, ValueError, asyncio.TimeoutError):
        pass
    finally:
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        for stream in (writer, upstream_writer):
            if stream:
                stream.close()
                try:
                    await stream.wait_closed()
                except OSError:
                    pass


async def main():
    server = await asyncio.start_server(handle, str(listen_ip), listen_port, backlog=128)
    async with server:
        await server.serve_forever()


asyncio.run(main())
