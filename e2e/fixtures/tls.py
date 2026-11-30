"""Terminate TLS for the isolated go-livepeer producer's SASL/PLAIN connection."""
import asyncio
import ssl


async def copy(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    finally:
        writer.close()


async def relay(reader, writer):
    upstream_reader, upstream_writer = await asyncio.open_connection("127.0.0.1", 9092)
    await asyncio.gather(copy(reader, upstream_writer), copy(upstream_reader, writer),
                         return_exceptions=True)


async def main():
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain("/cert.pem", "/key.pem")
    server = await asyncio.start_server(relay, "0.0.0.0", 9093, ssl=context)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
