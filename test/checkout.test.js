// Run with node --test test/checkout.test.js against a local MongoDB test server.
// Every run uses an isolated database and a fresh signing key.
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const mongoose = require("mongoose");
const port = Number(process.env.LL_TEST_MONGO_PORT || 27019);
const database = "ll_test_" + randomUUID().replaceAll("-", "");
process.env.MONGO_URI = "mongodb://127.0.0.1:" + port + "/" + database;
process.env.JWT_SECRET = randomUUID();
const app = require("../server");
const Product = require("../models/Product");
const User = require("../models/User");
const Order = require("../models/Order");

test("cash on delivery reserves stock once, then staff can record collection", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    server.close();
    if (mongoose.connection.name === database)
      await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await once(server, "listening");
  async function request(path, method = "GET", body, token) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    const res = await fetch(
      "http://127.0.0.1:" + server.address().port + "/api/" + path,
      { headers, method, body: JSON.stringify(body) },
    );
    return { status: res.status, data: await res.json() };
  }
  const { data: account, status } = await request("users/register", "POST", {
    name: "Test shopper",
    email: "shopper@example.invalid",
    password: randomUUID(),
  });
  assert.equal(status, 201);
  const token = account.token;
  await Product.init();
  const kit = await Product.create({
    name: "Count",
    description: "Counting kit",
    productCode: "LLN03",
    category: "Numbers",
    brand: "Learning Lounge",
    user: account.user._id,
    price: 400,
    countInStock: 3,
  });
  const checkout = {
    paymentMethod: "COD",
    checkoutItems: [{ productId: kit._id, quantity: 2, price: 1 }],
    shippingAddress: {
      firstName: "Test",
      lastName: "Shopper",
      address: "Example",
      city: "Pune",
      postalCode: "411001",
      country: "India",
      phone: "9999999999",
    },
  };
  const first = await request("checkout", "POST", checkout, token);
  assert.equal(first.status, 201);
  assert.equal(first.data.totalPrice, 800);
  const duplicate = await request("checkout", "POST", checkout, token);
  const url = "checkout/" + first.data._id;
  const legacy = await request(
    url + "/pay",
    "PUT",
    { paymentStatus: "paid" },
    token,
  );
  assert.equal(legacy.data.isPaid, false);
  const order = await request(url + "/finalize", "POST", {}, token);
  assert.equal(order.status, 201);
  assert.equal(order.data.isPaid, false);
  assert.equal(order.data.paymentStatus, "pending");
  assert.equal(
    (await request(url + "/finalize", "POST", {}, token)).data._id,
    order.data._id,
  );
  assert.equal(
    (
      await request(
        "checkout/" + duplicate.data._id + "/finalize",
        "POST",
        {},
        token,
      )
    ).status,
    409,
  );
  assert.equal((await Product.findById(kit._id)).countInStock, 1);
  assert.equal(await Order.countDocuments(), 1);
  const adminPath = "admin/orders/" + order.data._id;
  await User.updateOne({ _id: account.user._id }, { role: "admin" });
  assert.equal(
    (await request(adminPath, "PUT", { collected: true }, token)).status,
    400,
  );
  assert.equal(
    (await request(adminPath, "PUT", { status: "Delivered" }, token)).data
      .isPaid,
    false,
  );
  const paid = await request(adminPath, "PUT", { collected: true }, token);
  assert.equal(paid.data.isPaid, true);
  assert.ok(paid.data.paidAt);
});
