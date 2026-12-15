const express = require("express");
const Checkout = require("../models/Checkout");
const Cart = require("../models/Cart");
const Product = require("../models/Product");
const Order = require("../models/Order");
const User = require("../models/User");
const { protect } = require("../middleware/authMiddleware");

const router = express.Router();

// @route POST /api/checkout
// @desc Create a new checkout session
// @access Private
router.post("/", protect, async (req, res) => {
  const { checkoutItems, shippingAddress, paymentMethod } = req.body;

  if (
    !checkoutItems ||
    !Array.isArray(checkoutItems) ||
    checkoutItems.length === 0
  ) {
    return res.status(400).json({ message: "No items in checkout" });
  }

  if (paymentMethod !== "COD") {
    return res.status(400).json({ message: "Only cash on delivery is available." });
  }
  try {
    // Create a new checkout session
    let totalPrice = 0;
    const validatedCheckoutItems = [];

    for (const item of checkoutItems) {
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) {
        return res.status(400).json({ message: "Invalid quantity" });
      }
      const product = await Product.findById(item.productId);

      if (!product) {
        return res
          .status(404)
          .json({ message: `Product not found: ${item.productId}` });
      }

      // Check stock
      if (product.countInStock < item.quantity) {
        return res
          .status(400)
          .json({ message: `Insufficient stock for product: ${product.name}` });
      }

      // Use server-side price
      const price = product.price;

      totalPrice += price * item.quantity;

      validatedCheckoutItems.push({
        productId: product._id,
        name: product.name,
        image: product.images[0]?.url || "/logo.jpg",
        price: price,
        quantity: item.quantity,
        size: item.size || "",
        color: item.color || "",
      });
    }

    const newCheckout = await Checkout.create({
      user: req.user._id,
      checkoutItems: validatedCheckoutItems,
      shippingAddress,
      paymentMethod,
      totalPrice,
      paymentStatus: "Pending",
      isPaid: false,
    });

    // Update user's phone number if provided
    if (shippingAddress.phone) {
      await User.findByIdAndUpdate(req.user._id, {
        phone: shippingAddress.phone,
      });
      console.log(`Updated phone number for user: ${req.user._id}`);
    }

    console.log(`Checkout created for user: ${req.user._id}`);
    res.status(201).json(newCheckout);
  } catch (error) {
    if (error.name === "ValidationError") {
      return res.status(400).json({ message: "Please check your delivery details." });
    }
    console.error("Error Creating checkout session:", error);
    res.status(500).json({ message: "Server Error" });
  }
});


// Older storefronts call /pay before placing a COD order. Acknowledge the
// checkout without recording a payment. Only staff can confirm cash collection.
router.put("/:id/pay", protect, async (req, res) => {
  try {
    const checkout = await Checkout.findOne({
      _id: req.params.id, user: req.user._id, paymentMethod: "COD",
    });
    if (!checkout) return res.status(404).json({ message: "Checkout not found" });
    return res.json(checkout);
  } catch {
    return res.status(500).json({ message: "Could not load checkout" });
  }
});

router.post("/:id/finalize", protect, async (req, res) => {
  const filter = { _id: req.params.id, user: req.user._id };
  const reserved = [];
  let checkout;
  try {
    // Claim the checkout once. Reuse its ID in the orders collection so
    // retries after a lost response can return the original receipt.
    checkout = await Checkout.findOneAndUpdate(
      { ...filter, isFinalized: false, paymentMethod: "COD" },
      { $set: { isFinalized: true, finalizedAt: new Date() } },
      { new: true },
    );
    if (!checkout) {
      const receipt = await Order.findOne(filter);
      if (receipt) return res.json(receipt);
      return res.status(409).json({ message: "Checkout unavailable. Check My orders before retrying." });
    }

    for (const item of checkout.checkoutItems) {
      const product = await Product.findOneAndUpdate(
        { _id: item.productId, countInStock: { $gte: item.quantity } },
        { $inc: { countInStock: -item.quantity } },
      );
      if (!product) {
        throw Object.assign(new Error("Insufficient stock for " + item.name), { status: 409 });
      }
      reserved.push(item);
    }

    const order = await Order.create({
      ...filter,
      orderItems: checkout.checkoutItems,
      shippingAddress: checkout.shippingAddress,
      paymentMethod: "COD",
      totalPrice: checkout.totalPrice,
      isPaid: false,
      paymentStatus: "pending",
    });
    // An order exists at this point. A cart cleanup failure must never
    // restore stock or allow another order to be submitted.
    await Cart.findOneAndDelete({ user: checkout.user }).catch(error =>
      console.error("Cart cleanup failed", error.message),
    );
    return res.status(201).json(order);
  } catch (error) {
    if (checkout) {
      try {
        for (const item of reserved) {
          await Product.updateOne({ _id: item.productId }, { $inc: { countInStock: item.quantity } });
        }
        await Checkout.updateOne(filter, { $set: { isFinalized: false }, $unset: { finalizedAt: 1 } });
      } catch (rollbackError) {
        console.error("Checkout rollback failed", checkout._id, rollbackError.message);
      }
    }
    if (error.status === 409) return res.status(409).json({ message: error.message });
    console.error("Order creation failed", error.message);
    return res.status(500).json({ message: "Could not place order. Please try again." });
  }
});

module.exports = router;
