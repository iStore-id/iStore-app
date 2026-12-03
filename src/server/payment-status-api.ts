import { OrderRepository } from "./supabase/order-repository.js";
import { PaymentRouter } from "./payment-router.js";
import { logSystem } from "./system-log-service.js";
import { transitionOrderState } from "./state-machine.js";
import { safeRecordPaymentReceived } from "./ledger-service.js";
import { processOmqrisCallbackLifecycle } from "./omqris-lifecycle.js";

export async function getPaymentStatusHandler(req: any, res: any) {
  try {
    const { invoice } = req.params;
    if (!invoice) return res.status(400).json({ success: false, message: "Invoice is required" });

    // 1. Auth check
    const orderRepo = OrderRepository.getInstance();
    const order = await orderRepo.getOrderByInvoice(invoice) || await orderRepo.getOrderById(invoice);

    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    
    // Check ownership if user ID is available
    const requestUserId = req.user?.uid || req.user?.id;
    if (req.user && order.userId && order.userId !== requestUserId && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }

    const gatewayCode = (order.paymentGatewayCode || "").toLowerCase().trim();
    if (gatewayCode !== 'doit' && gatewayCode !== 'omqris' && gatewayCode !== 'tripay' && gatewayCode !== 'hoose') {
      return res.status(400).json({ success: false, message: "Gateway not supported for status inquiry" });
    }

    // 2. Call provider inquiry
    const provider = PaymentRouter.getInstance().getProvider(gatewayCode);
    const statusResult = await provider.getPaymentStatus({
      orderId: order.invoice || order.id,
      transactionId: order.gatewayTransactionId || undefined
    });

    // OmQris status inquiry is also a recovery path when its webhook was delayed or missed.
    // Never trust a client-supplied status: this state transition uses the server-side provider inquiry.
    if (gatewayCode === "omqris" && String(statusResult.status || "").toUpperCase() === "PAID") {
      const providerBaseAmount = Number(statusResult.grossAmount || 0);
      const expectedBaseAmount = Number(order.totalAmount || 0);

      // OmQris reports the base amount separately from its documented fee/unique-code total.
      // Compare base-to-base; do not compare the QRIS total (which can include provider additions)
      // with the iStore order's base amount.
      if (
        !Number.isFinite(providerBaseAmount) ||
        providerBaseAmount <= 0 ||
        !Number.isFinite(expectedBaseAmount) ||
        Math.abs(providerBaseAmount - expectedBaseAmount) > 1
      ) {
        logSystem("CRITICAL", "PAYMENT", "OMQRIS_STATUS_AMOUNT_MISMATCH",
          `Nominal dasar OmQris tidak cocok untuk order ${order.id}`, "omqris-status-inquiry", {
            orderId: order.id,
            httpStatus: 409,
            outcome: "BLOCKED",
            metadata: { expectedBaseAmount, providerBaseAmount }
          });
        return res.status(409).json({
          success: false,
          message: "OmQris confirmed a payment status but the base amount requires review."
        });
      }

      if (String(order.paymentStatus || "").toLowerCase() !== "paid") {
        const lifecycleResult = await processOmqrisCallbackLifecycle(
          {
            orderId: order.id,
            targetState: "PAID",
            eventStatus: String(statusResult.transactionStatus || statusResult.status),
            order
          },
          {
            transitionOrderState: (orderId, state, payload, reason) =>
              transitionOrderState(orderId, state as any, payload, reason),
            getOrderById: (orderId) => orderRepo.getOrderById(orderId),
            recordPaymentReceived: (orderId, paidOrder, source) =>
              safeRecordPaymentReceived(orderId, paidOrder, "SYSTEM", { source }),
            enqueueFulfillment: async (orderId, idempotencyKey) => {
              const { JobService } = await import("./job-service.js");
              return JobService.getInstance().enqueue({
                type: "FULFILLMENT",
                payload: { orderId },
                priority: "HIGH",
                referenceId: orderId,
                idempotencyKey
              });
            },
            markProcessed: () => {},
            clearProcessing: () => {}
          }
        );

        if (lifecycleResult.statusCode !== 200) {
          return res.status(lifecycleResult.statusCode).json({
            success: false,
            message: lifecycleResult.body.message
          });
        }
      }

      const refreshedOrder = await orderRepo.getOrderById(order.id);
      return res.status(200).json({
        success: true,
        data: {
          ...statusResult,
          status: String(refreshedOrder?.paymentStatus || "").toUpperCase() === "PAID" ? "PAID" : statusResult.status,
          orderPaymentStatus: refreshedOrder?.paymentStatus || order.paymentStatus
        }
      });
    }

    if (gatewayCode === "tripay" && String(statusResult.status || "").toUpperCase() === "PAID") {
      const providerAmount = Number(statusResult.grossAmount || 0);
      const expectedAmount = Number(order.totalAmount || 0);
      if (!Number.isSafeInteger(providerAmount) || providerAmount <= 0 || providerAmount !== expectedAmount) {
        logSystem("CRITICAL", "PAYMENT", "TRIPAY_STATUS_AMOUNT_MISMATCH",
          `Nominal TriPay tidak cocok untuk order ${order.id}`, "tripay-status-inquiry", {
            orderId: order.id,
            httpStatus: 409,
            outcome: "BLOCKED",
            metadata: { expectedAmount, providerAmount }
          });
        return res.status(409).json({ success: false, message: "TriPay confirmed payment but the amount requires review." });
      }

      if (String(order.paymentStatus || "").toLowerCase() !== "paid") {
        try {
          await transitionOrderState(order.id, "PAID" as any, {
            gatewayTransactionId: order.gatewayTransactionId || statusResult.rawData?.reference,
            gatewayPaymentType: statusResult.rawData?.payment_method || statusResult.rawData?.payment_method_code || order.gatewayPaymentType,
            gatewayResponse: statusResult.rawData || statusResult
          }, "TriPay status inquiry confirmed payment");
        } catch (transitionError: any) {
          const refreshed = await orderRepo.getOrderById(order.id);
          if (String(refreshed?.paymentStatus || "").toLowerCase() !== "paid") {
            logSystem("WARN", "PAYMENT", "TRIPAY_STATUS_TRANSITION_REQUIRES_REVIEW",
              String(transitionError?.message || "TriPay paid status could not be applied"), "tripay-status-inquiry", {
                orderId: order.id,
                httpStatus: 409,
                outcome: "BLOCKED"
              });
            return res.status(409).json({ success: false, message: "TriPay reports PAID, but the order state requires reconciliation." });
          }
        }
      }

      // Always retry idempotent ledger/fulfillment work for confirmed PAID orders.
      const refreshed = await orderRepo.getOrderById(order.id);
      if (refreshed && String(refreshed.paymentStatus || "").toLowerCase() === "paid") {
        await safeRecordPaymentReceived(order.id, refreshed, "SYSTEM", { source: "TriPay Status Inquiry" });
        const { JobService } = await import("./job-service.js");
        await JobService.getInstance().enqueue({
          type: "FULFILLMENT",
          payload: { orderId: order.id },
          priority: "HIGH",
          referenceId: order.id,
          idempotencyKey: `fulfillment_${order.id}`
        });
      }
      return res.status(200).json({
        success: true,
        data: {
          status: String(refreshed?.paymentStatus || "").toLowerCase() === "paid" ? "PAID" : statusResult.status,
          transactionStatus: statusResult.transactionStatus,
          grossAmount: statusResult.grossAmount,
          orderPaymentStatus: refreshed?.paymentStatus || order.paymentStatus,
          expiresAt: statusResult.rawData?.expired_at || statusResult.rawData?.expires_at || order.gatewayResponse?.expiresAt || null
        }
      });
    }

    if (gatewayCode === "hoose" && String(statusResult.status || "").toUpperCase() === "EXPIRED") {
      const returnedOrderId = String(statusResult.rawData?.order_id || "").trim();
      const returnedTransactionId = String(statusResult.rawData?.transaction_id || "").trim();
      if (
        (returnedOrderId && returnedOrderId !== String(order.invoice || order.id)) ||
        (returnedTransactionId && order.gatewayTransactionId && returnedTransactionId !== order.gatewayTransactionId)
      ) {
        logSystem("WARN", "PAYMENT", "HOOSE_EXPIRED_STATUS_ID_MISMATCH",
          `Identitas transaksi kedaluwarsa Hoose tidak cocok untuk order ${order.id}`, "hoose-status-inquiry", {
            orderId: order.id,
            httpStatus: 409,
            outcome: "BLOCKED"
          });
        return res.status(409).json({ success: false, message: "Hoose confirmed an expired status but transaction details require review." });
      }

      if (String(order.paymentStatus || "").toLowerCase() === "pending") {
        try {
          await transitionOrderState(order.id, "EXPIRED" as any, {
            gatewayResponse: {
              ...(order.gatewayResponse || {}),
              ...(statusResult.rawData || {}),
              expiresAt: statusResult.rawData?.expired_at || statusResult.rawData?.expires_at || order.gatewayResponse?.expiresAt || null
            }
          }, "Hoose status inquiry confirmed QRIS expiration");
        } catch (transitionError: any) {
          const refreshed = await orderRepo.getOrderById(order.id);
          if (String(refreshed?.paymentStatus || "").toLowerCase() !== "expired") {
            logSystem("WARN", "PAYMENT", "HOOSE_EXPIRED_TRANSITION_REQUIRES_REVIEW",
              String(transitionError?.message || "Hoose expired status could not be applied"), "hoose-status-inquiry", {
                orderId: order.id,
                httpStatus: 409,
                outcome: "BLOCKED"
              });
            return res.status(409).json({ success: false, message: "Hoose reports EXPIRED, but the order state requires reconciliation." });
          }
        }
      }

      const refreshed = await orderRepo.getOrderById(order.id);
      return res.status(200).json({
        success: true,
        data: {
          status: "EXPIRED",
          transactionStatus: statusResult.transactionStatus,
          orderPaymentStatus: refreshed?.paymentStatus || order.paymentStatus,
          expiresAt: statusResult.rawData?.expired_at || statusResult.rawData?.expires_at || order.gatewayResponse?.expiresAt || null
        }
      });
    }

    if (gatewayCode === "hoose" && String(statusResult.status || "").toUpperCase() === "PAID") {
      const providerAmount = Number(statusResult.grossAmount || 0);
      const expectedAmount = Number(order.totalAmount || 0);
      const returnedOrderId = String(statusResult.rawData?.order_id || "").trim();
      const returnedTransactionId = String(statusResult.rawData?.transaction_id || "").trim();
      const returnedFinalAmount = statusResult.rawData?.final_amount !== undefined ? Number(statusResult.rawData.final_amount) : null;
      const returnedUniqueCode = statusResult.rawData?.unique_code !== undefined ? Number(statusResult.rawData.unique_code) : null;
      const expectedFinalAmount = Number(order.gatewayResponse?.totalAmount ?? 0);
      const expectedUniqueCode = Number(order.gatewayResponse?.feeAmount ?? 0);
      const ledgerFinalAmount = returnedFinalAmount ?? expectedFinalAmount;
      const ledgerUniqueCode = returnedUniqueCode ?? expectedUniqueCode;
      if (
        !Number.isSafeInteger(providerAmount) || providerAmount <= 0 || providerAmount !== expectedAmount ||
        (returnedOrderId && returnedOrderId !== String(order.invoice || order.id)) ||
        (returnedTransactionId && order.gatewayTransactionId && returnedTransactionId !== order.gatewayTransactionId) ||
        (returnedFinalAmount !== null && (!Number.isSafeInteger(returnedFinalAmount) || (expectedFinalAmount > 0 && returnedFinalAmount !== expectedFinalAmount))) ||
        (returnedUniqueCode !== null && (!Number.isSafeInteger(returnedUniqueCode) || (Number.isSafeInteger(expectedUniqueCode) && returnedUniqueCode !== expectedUniqueCode))) ||
        !Number.isSafeInteger(ledgerFinalAmount) || ledgerFinalAmount !== expectedAmount + ledgerUniqueCode ||
        !Number.isSafeInteger(ledgerUniqueCode) || ledgerUniqueCode < 0 || ledgerUniqueCode > 999
      ) {
        logSystem("CRITICAL", "PAYMENT", "HOOSE_STATUS_AMOUNT_OR_ID_MISMATCH",
          `Nominal atau identitas transaksi Hoose.id tidak cocok untuk order ${order.id}`, "hoose-status-inquiry", {
            orderId: order.id,
            httpStatus: 409,
            outcome: "BLOCKED",
            metadata: { expectedAmount, providerAmount, returnedOrderId, returnedTransactionId }
          });
        return res.status(409).json({ success: false, message: "Hoose.id confirmed payment but transaction details require review." });
      }

      if (String(order.paymentStatus || "").toLowerCase() !== "paid") {
        try {
          await transitionOrderState(order.id, "PAID" as any, {
            gatewayTransactionId: order.gatewayTransactionId || returnedTransactionId || undefined,
            gatewayPaymentType: "qris",
            gatewayResponse: {
              ...(order.gatewayResponse || {}),
              ...(statusResult.rawData || {}),
              totalAmount: ledgerFinalAmount,
              feeAmount: ledgerUniqueCode
            }
          }, "Hoose.id status inquiry confirmed payment");
        } catch (transitionError: any) {
          const refreshed = await orderRepo.getOrderById(order.id);
          if (String(refreshed?.paymentStatus || "").toLowerCase() !== "paid") {
            logSystem("WARN", "PAYMENT", "HOOSE_STATUS_TRANSITION_REQUIRES_REVIEW",
              String(transitionError?.message || "Hoose.id paid status could not be applied"), "hoose-status-inquiry", {
                orderId: order.id,
                httpStatus: 409,
                outcome: "BLOCKED"
              });
            return res.status(409).json({ success: false, message: "Hoose.id reports PAID, but the order state requires reconciliation." });
          }
        }
      }

      const refreshed = await orderRepo.getOrderById(order.id);
      if (refreshed && String(refreshed.paymentStatus || "").toLowerCase() === "paid") {
        const ledgerOrderData = {
          ...refreshed,
          gatewayResponse: {
            ...(refreshed.gatewayResponse || {}),
            totalAmount: ledgerFinalAmount,
            feeAmount: ledgerUniqueCode
          }
        };
        await safeRecordPaymentReceived(order.id, ledgerOrderData, "SYSTEM", { source: "Hoose.id Status Inquiry" });
        const { JobService } = await import("./job-service.js");
        await JobService.getInstance().enqueue({
          type: "FULFILLMENT",
          payload: { orderId: order.id },
          priority: "HIGH",
          referenceId: order.id,
          idempotencyKey: `fulfillment_${order.id}`
        });
      }
      return res.status(200).json({
        success: true,
        data: {
          ...statusResult,
          status: String(refreshed?.paymentStatus || "").toLowerCase() === "paid" ? "PAID" : statusResult.status,
          orderPaymentStatus: refreshed?.paymentStatus || order.paymentStatus
        }
      });
    }

    if (gatewayCode === "hoose") {
      return res.status(200).json({
        success: true,
        data: {
          status: statusResult.status,
          transactionStatus: statusResult.transactionStatus,
          grossAmount: statusResult.grossAmount,
          orderPaymentStatus: order.paymentStatus,
          expiresAt: statusResult.rawData?.expired_at || statusResult.rawData?.expires_at || order.gatewayResponse?.expiresAt || null
        }
      });
    }

    return res.status(200).json({ success: true, data: statusResult });
  } catch (error: any) {
    console.error("[Payment Status Inquiry Error]", error);
    return res.status(500).json({ success: false, message: error.message });
  }
}
