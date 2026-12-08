/**
 * The payment gateway contract (test/helpers/gatewayContract.ts), run against the gateways this repository ships or
 * uses in tests. A real gateway plugs in the same way; see docs/testing.md "Plugging in a real gateway".
 */
import { FakeGateway } from "../../src/gateway/fake.js";
import { CONTRACT, ControlledGateway, DelayedGateway, paymentGatewayContract } from "../helpers/index.js";

// BUG-17 fixed: FakeGateway refuses zero, negative and fractional amounts, so it has no known failures left.
const fakeKnownFailures = {};

paymentGatewayContract("FakeGateway", {
  make: () => new FakeGateway(),
  approvedCustomer: () => "cus_contract_ok",
  declinedCustomer: (g) => {
    g.decline("cus_contract_declined", "card_declined");
    return { customerId: "cus_contract_declined", code: "card_declined" };
  },
  knownFailures: fakeKnownFailures,
});

paymentGatewayContract("FakeGateway behind 5-25 ms of network latency", {
  make: () => new DelayedGateway(new FakeGateway(), () => 5 + Math.floor(Math.random() * 20)),
  approvedCustomer: () => "cus_contract_ok",
  declinedCustomer: (g) => {
    (g.inner as FakeGateway).decline("cus_contract_declined", "insufficient_funds");
    return { customerId: "cus_contract_declined", code: "insufficient_funds" };
  },
  knownFailures: fakeKnownFailures,
});

paymentGatewayContract("ControlledGateway (the test wrapper) around FakeGateway", {
  make: () => new ControlledGateway(),
  approvedCustomer: () => "cus_contract_ok",
  declinedCustomer: (g) => {
    g.fake.decline("cus_contract_declined", "card_stolen");
    return { customerId: "cus_contract_declined", code: "card_stolen" };
  },
  knownFailures: fakeKnownFailures,
});
