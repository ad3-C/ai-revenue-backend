require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

// ==========================================
// DATABASE CONNECTION
// ==========================================
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});

pool.connect()
    .then(() => console.log('✅ Supabase PostgreSQL Connected Successfully'))
    .catch(err => console.error('❌ Database Connection Error:', err));

// ==========================================
// CREATE TABLES
// ==========================================
const createTables = async () => {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS wallets (
                id SERIAL PRIMARY KEY,
                user_id VARCHAR(50) UNIQUE NOT NULL,
                balance DECIMAL(15,2) DEFAULT 0,
                total_deposited DECIMAL(15,2) DEFAULT 0,
                total_withdrawn DECIMAL(15,2) DEFAULT 0,
                last_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        
        await pool.query(`
            CREATE TABLE IF NOT EXISTS transactions (
                id SERIAL PRIMARY KEY,
                user_id VARCHAR(50) NOT NULL,
                type VARCHAR(10) NOT NULL CHECK (type IN ('credit', 'debit')),
                amount DECIMAL(15,2) NOT NULL,
                razorpay_order_id VARCHAR(100),
                razorpay_payment_id VARCHAR(100),
                razorpay_signature TEXT,
                status VARCHAR(20) DEFAULT 'pending',
                description TEXT,
                upi_id VARCHAR(100),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        
        console.log('✅ Database tables created');
    } catch (error) {
        console.error('❌ Error creating tables:', error);
    }
};

createTables();

// ==========================================
// RAZORPAY INITIALIZATION
// ==========================================
const razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
});

// ==========================================
// HEALTH CHECK
// ==========================================
app.get('/', (req, res) => {
    res.json({ 
        status: '✅ AI Revenue Backend Running',
        database: 'Supabase PostgreSQL',
        timestamp: new Date().toISOString(),
        version: '1.0.0'
    });
});

// ==========================================
// 1. CREATE PAYMENT ORDER
// ==========================================
app.post('/api/create-order', async (req, res) => {
    try {
        const { amount, description } = req.body;
        
        if (!amount || amount <= 0) {
            return res.status(400).json({ error: "Invalid amount" });
        }

        const order = await razorpay.orders.create({
            amount: Math.round(amount * 100),
            currency: 'INR',
            receipt: `receipt_${Date.now()}`,
            notes: { description: description || 'AI Revenue' }
        });
        
        await pool.query(
            `INSERT INTO transactions (user_id, type, amount, razorpay_order_id, description, status) 
             VALUES ($1, $2, $3, $4, $5, $6)`,
            ['user_001', 'credit', amount, order.id, description, 'pending']
        );

        res.json({ 
            orderId: order.id, 
            amount: order.amount, 
            key: process.env.RAZORPAY_KEY_ID 
        });
    } catch (error) {
        console.error('Create Order Error:', error);
        res.status(500).json({ error: "Failed to create order" });
    }
});

// ==========================================
// 2. VERIFY PAYMENT & CREDIT WALLET
// ==========================================
app.post('/api/verify-payment', async (req, res) => {
    const client = await pool.connect();
    try {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature, amount } = req.body;
        
        const body = razorpay_order_id + "|" + razorpay_payment_id;
        const expectedSignature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
                                        .update(body.toString())
                                        .digest('hex');

        if (expectedSignature !== razorpay_signature) {
            return res.status(400).json({ success: false, message: "Invalid signature" });
        }

        await client.query('BEGIN');

        await client.query(
            `UPDATE transactions 
             SET status = 'success', razorpay_payment_id = $1, razorpay_signature = $2 
             WHERE razorpay_order_id = $3`,
            [razorpay_payment_id, razorpay_signature, razorpay_order_id]
        );

        const walletCheck = await client.query(
            'SELECT * FROM wallets WHERE user_id = $1',
            ['user_001']
        );

        if (walletCheck.rows.length > 0) {
            await client.query(
                `UPDATE wallets 
                 SET balance = balance + $1, 
                     total_deposited = total_deposited + $1,
                     last_updated = CURRENT_TIMESTAMP
                 WHERE user_id = $2`,
                [amount, 'user_001']
            );
        } else {
            await client.query(
                `INSERT INTO wallets (user_id, balance, total_deposited, total_withdrawn) 
                 VALUES ($1, $2, $2, 0)`,
                ['user_001', amount]
            );
        }

        const updatedWallet = await client.query(
            'SELECT balance FROM wallets WHERE user_id = $1',
            ['user_001']
        );

        await client.query('COMMIT');

        res.json({ 
            success: true, 
            message: "Payment verified & wallet credited!", 
            newBalance: updatedWallet.rows[0].balance,
            transactionId: razorpay_payment_id
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Verify Payment Error:', error);
        res.status(500).json({ error: "Verification failed" });
    } finally {
        client.release();
    }
});

// ==========================================
// 3. GET WALLET STATS
// ==========================================
app.get('/api/stats', async (req, res) => {
    try {
        const walletResult = await pool.query(
            'SELECT * FROM wallets WHERE user_id = $1',
            ['user_001']
        );
        
        const wallet = walletResult.rows[0] || {
            balance: 0,
            total_deposited: 0,
            total_withdrawn: 0
        };

        const txnResult = await pool.query(
            `SELECT * FROM transactions 
             ORDER BY created_at DESC 
             LIMIT 50`
        );

        res.json({ 
            wallet: {
                balance: parseFloat(wallet.balance),
                totalDeposited: parseFloat(wallet.total_deposited),
                totalWithdrawn: parseFloat(wallet.total_withdrawn)
            },
            recentTransactions: txnResult.rows,
            totalRevenue: parseFloat(wallet.total_deposited),
            transactionCount: txnResult.rows.length
        });
    } catch (error) {
        console.error('Stats Error:', error);
        res.status(500).json({ error: "Failed to fetch stats" });
    }
});

// ==========================================
// 4. WITHDRAWAL (PAYOUT)
// ==========================================
app.post('/api/withdraw', async (req, res) => {
    const client = await pool.connect();
    try {
        const { amount, upiId, name } = req.body;
        
        if (!amount || amount <= 0) {
            return res.status(400).json({ error: "Invalid amount" });
        }

        await client.query('BEGIN');

        const walletCheck = await client.query(
            'SELECT balance FROM wallets WHERE user_id = $1',
            ['user_001']
        );

        if (walletCheck.rows.length === 0 || parseFloat(walletCheck.rows[0].balance) < amount) {
            await client.query('ROLLBACK');
            return res.status(400).json({ 
                error: "Insufficient wallet balance",
                available: walletCheck.rows[0] ? parseFloat(walletCheck.rows[0].balance) : 0
            });
        }

        const fundAccount = await razorpay.fundAccount.create({
            name: name,
            contact: "9999999999",
            type: "vpa",
            vpa: { address: upiId, name: name }
        });

        const payout = await razorpay.payouts.create({
            account_number: process.env.RAZORPAY_SETTLEMENT_ACCOUNT,
            fund_account_id: fundAccount.id,
            amount: Math.round(amount * 100),
            currency: "INR",
            mode: "UPI",
            purpose: "revenue_payout",
            narration: "AI Platform Withdrawal"
        });

        await client.query(
            `UPDATE wallets 
             SET balance = balance - $1, 
                 total_withdrawn = total_withdrawn + $1,
                 last_updated = CURRENT_TIMESTAMP
             WHERE user_id = $2`,
            [amount, 'user_001']
        );

        await client.query(
            `INSERT INTO transactions (user_id, type, amount, description, status, razorpay_payment_id, upi_id) 
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            ['user_001', 'debit', amount, `Withdrawal to ${upiId}`, 'success', payout.id, upiId]
        );

        const updatedWallet = await client.query(
            'SELECT balance FROM wallets WHERE user_id = $1',
            ['user_001']
        );

        await client.query('COMMIT');

        res.json({ 
            success: true, 
            message: "Withdrawal initiated!",
            payoutId: payout.id,
            newBalance: parseFloat(updatedWallet.rows[0].balance)
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Withdrawal Error:', error);
        res.status(500).json({ error: "Withdrawal failed" });
    } finally {
        client.release();
    }
});

// ==========================================
// START SERVER
// ==========================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 AI Revenue Backend running on port ${PORT}`);
    console.log(`📊 Database: Supabase PostgreSQL`);
});
