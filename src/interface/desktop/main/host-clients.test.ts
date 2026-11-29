import assert from "node:assert/strict";
import test from "node:test";
import { HostClients, LOCAL_HOST_ID } from "./host-clients.js";

/** A stand-in for a daemon connection that can be closed from the test or by itself. */
function fakeClient() {
  let end!: () => void;
  const closed = new Promise<void>((done) => (end = done));
  const client = {
    closeCalls: 0,
    closed,
    close() {
      client.closeCalls += 1;
      end();
    },
    drop: () => end(),
  };
  return client;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the client registered for a host is the one requests get", () => {
  const hosts = new HostClients<ReturnType<typeof fakeClient>>();
  const client = fakeClient();
  hosts.register(LOCAL_HOST_ID, client);
  assert.equal(hosts.get(LOCAL_HOST_ID), client);
  assert.equal(hosts.has(LOCAL_HOST_ID), true);
});

test("asking for a host that was never registered fails with a sentence", () => {
  const hosts = new HostClients<ReturnType<typeof fakeClient>>();
  assert.equal(hosts.has("box-1"), false);
  assert.throws(() => hosts.get("box-1"), /^Error: No Kairo host named "box-1" is registered\.$/);
});

test("a host whose connection closed is unavailable and reported as lost once", async () => {
  const lost: string[] = [];
  const hosts = new HostClients<ReturnType<typeof fakeClient>>((hostId) => lost.push(hostId));
  const client = fakeClient();
  hosts.register(LOCAL_HOST_ID, client);
  client.drop();
  await settle();
  assert.deepEqual(lost, [LOCAL_HOST_ID]);
  assert.equal(hosts.has(LOCAL_HOST_ID), false);
  assert.throws(() => hosts.get(LOCAL_HOST_ID), /^Error: Kairo runtime is unavailable\.$/);
});

test("an older connection closing leaves the newer one for the same host in place", async () => {
  const lost: string[] = [];
  const hosts = new HostClients<ReturnType<typeof fakeClient>>((hostId) => lost.push(hostId));
  const stale = fakeClient();
  const fresh = fakeClient();
  hosts.register(LOCAL_HOST_ID, stale);
  hosts.register(LOCAL_HOST_ID, fresh);
  stale.drop();
  await settle();
  assert.equal(hosts.get(LOCAL_HOST_ID), fresh);
  assert.deepEqual(lost, []);
});

test("closing all closes every client without reporting them as lost", async () => {
  const lost: string[] = [];
  const hosts = new HostClients<ReturnType<typeof fakeClient>>((hostId) => lost.push(hostId));
  const local = fakeClient();
  const box = fakeClient();
  hosts.register(LOCAL_HOST_ID, local);
  hosts.register("box-1", box);
  hosts.closeAll();
  await settle();
  assert.equal(local.closeCalls, 1);
  assert.equal(box.closeCalls, 1);
  assert.equal(hosts.has(LOCAL_HOST_ID), false);
  assert.equal(hosts.has("box-1"), false);
  assert.deepEqual(lost, []);
});
