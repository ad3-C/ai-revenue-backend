require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

// MongoDB Connection
mongoose.connect(process.env.MONGODB_URI)
    .then(() => console.log('✅ MongoDB Connected Successfully'))
    .catch(err => console.error('❌ MongoDB Connection Error:', err));

// Transaction Model
const TransactionSchema = new mongoose.Schema({
    userId: { type: String, default: 'user_001' },
    type: { type: String, enum: ['credit', 'debit'], required: true },
    amount: { type: Number, required: true },
    razorpayOrderId: String,
    razorpayPaymentId: String,
    razorpaySignature: String,
    status: { type: String, enum: ['pending', 'success', 'failed'], default: 'pending' },
    description: String,
    upiId: String,
    createdAt: { type: Date, default: Date.now }
});
const Transaction = mongoose.model('Transaction', TransactionSchema);

// Wallet Model
const WalletSchema = new mongoose.Schema({
    userId: { type: String, default: 'user_001', unique: true },
    balance: { type: Number, default: 0 },
    totalDeposited: { type: Number, default: 0 },
    totalWithdrawn: { type: Number, default: 0 },
    lastUpdated: { type: Date, default: Date.now }
});
const Wallet = mongoose.model('Wallet', WalletSchema);

// Razorpay Initialization
const razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
});

// Health Check Endpoint
app.get('/', (req, res) => {
    res.json({ 
        status: '✅ AI Revenue Backend Running',
        timestamp: new Date().toISOString(),
        version: '1.0.0',
        message: 'Server is live and ready!'
    });
});

// 1. CREATE PAYMENT ORDER
app.post('/api/create-order', async (req, res) => {
    try {
        const { amount, description } = req.body;
        
        if (!amount || amount <= 0) {
            return res.status(400).json({ error: "Invalid amount" });
        }

        const options = {
            amount: Math.round(amount * 100),
            currency: 'INR',
            receipt: `receipt_${Date.now()}`,
            notes: { description: description || 'AI Revenue Generation' }
        };

        const order = await razorpay.orders.create(options);
        
        await Transaction.create({
            type: 'credit',
            amount: amount,
            razorpayOrderId: order.id,
            description: description,
            status: 'pending'
        });

        res.json({ 
            orderId: order.id, 
            amount: order.amount, 
            currency: order.currency,
            key: process.env.RAZORPAY_KEY_ID 
        });
    } catch (error) {
        console.error('Create Order Error:', error);
        res.status(500).json({ error: "Failed to create order", details: error.message });
    }
});

// 2. VERIFY PAYMENT & CREDIT WALLET
app.post('/api/verify-payment', async (req, res) => {
    try {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature, amount, description } = req.body;
        
        const body = razorpay_order_id + "|" + razorpay_payment_id;
        const expectedSignature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
                                        .update(body.toString())
                                        .digest('hex');

        if (expectedSignature === razorpay_signature) {
            await Transaction.findOneAndUpdate(
                { razorpayOrderId: razorpay_order_id },
                { 
                    status: 'success', 
                    razorpayPaymentId: razorpay_payment_id,
                    razorpaySignature: razorpay_signature
                }
            );

            let wallet = await Wallet.findOne({ userId: 'user_001' });
            if (!wallet) {
                wallet = await Wallet.create({ userId: 'user_001' });
            }
            
            wallet.balance += amount;
            wallet.totalDeposited += amount;
            wallet.lastUpdated = new Date();
            await wallet.save();

            res.json({ 
                success: true, 
                message: "Payment verified & wallet credited!", 
                newBalance: wallet.balance,
                transactionId: razorpay_payment_id
            });
        } else {
            res.status(400).json({ success: false, message: "Invalid signature" });
        }
    } catch (error) {
        console.error('Verify Payment Error:', error);
        res.status(500).json({ error: "Verification failed", details: error.message });
    }
});

// 3. GET WALLET STATS
app.get('/api/stats', async (req, res) => {
    try {
        const wallet = await Wallet.findOne({ userId: 'user_001' }) || { 
            balance: 0, 
            totalDeposited: 0, 
            totalWithdrawn: 0 
        };
        
        const recentTxns = await Transaction.find()
            .sort({ createdAt: -1 })
            .limit(50)
            .select('-razorpaySignature');

        res.json({ 
            wallet,
            recentTransactions: recentTxns,
            totalRevenue: wallet.totalDeposited,
            transactionCount: recentTxns.length
        });
    } catch (error) {
        console.error('Stats Error:', error);
        res.status(500).json({ error: "Failed to fetch stats" });
    }
});

// 4. CREATE FUND ACCOUNT
app.post('/api/create-fund-account', async (req, res) => {
    try {
        const { name, contact, upiId, type } = req.body;
        
        const accountData = {
            contact: contact || "9999999999",
            name: name,
            type: type || "vpa"
        };

        if (type === "vpa" && upiId) {
            accountData.vpa = { address: upiId, name: name };
        }

        const fundAccount = await razorpay.fundAccount.create(accountData);
        
        res.json({ 
            success: true, 
            fundAccountId: fundAccount.id,
            message: "Fund account created"
        });
    } catch (error) {
        console.error('Create Fund Account Error:', error);
        res.status(500).json({ error: "Failed to create fund account", details: error.message });
    }
});

// 5. WITHDRAWAL (PAYOUT)
app.post('/api/withdraw', async (req, res) => {
    try {
        const { amount, upiId, name, fundAccountId } = req.body;
        
        if (!amount || amount <= 0) {
            return res.status(400).json({ error: "Invalid amount" });
        }

        const wallet = await Wallet.findOne({ userId: 'user_001' });

        if (!wallet || wallet.balance < amount) {
            return res.status(400).json({ 
                error: "Insufficient wallet balance",
                available: wallet ? wallet.balance : 0
            });
        }

        let finalFundAccountId = fundAccountId;

        if (!finalFundAccountId) {
            if (!upiId || !name) {
                return res.status(400).json({ error: "UPI ID and name required" });
            }

            const fundAccount = await razorpay.fundAccount.create({
                name: name,
                contact: "9999999999",
                type: "vpa",
                vpa: { address: upiId, name: name }
            });

            finalFundAccountId = fundAccount.id;
        }

        const payout = await razorpay.payouts.create({
            account_number: process.env.RAZORPAY_SETTLEMENT_ACCOUNT,
            fund_account_id: finalFundAccountId,
            amount: Math.round(amount * 100),
            currency: "INR",
            mode: "UPI",
            purpose: "revenue_payout",
            queue_if_low_balance: true,
            narration: "AI Platform Withdrawal"
        });

        wallet.balance -= amount;
        wallet.totalWithdrawn += amount;
        wallet.lastUpdated = new Date();
        await wallet.save();

        await Transaction.create({
            type: 'debit',
            amount: amount,
            description: `Withdrawal to ${upiId || 'bank account'}`,
            status: 'success',
            razorpayPaymentId: payout.id,
            upiId: upiId
        });

        res.json({ 
            success: true, 
            message: "Withdrawal initiated! Funds will reach in 1-2 days.",
            payoutId: payout.id,
            status: payout.status,
            newBalance: wallet.balance
        });
    } catch (error) {
        console.error('Withdrawal Error:', error);
        res.status(500).json({ error: "Withdrawal failed", details: error.message });
    }
});

// Start Server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 AI Revenue Backend running on port ${PORT}`);
    console.log(`📊 Environment: ${process.env.NODE_ENV || 'development'}`);
});
