import mongoose from 'mongoose';
import ChatMessage from '../models/ChatMessage.js';
import Transaction from '../models/Transaction.js';
import Product from '../models/Product.js';
import { getDashboardSummary } from '../services/financialAnalyticsService.js';
import { getBudgetOverview } from '../services/budgetService.js';
import { answerFinancialQuery } from '../services/aiService.js';
import { searchSemanticTransactions } from '../services/vectorService.js';

const MONTH_PATTERNS = [
  { month: 1, regex: /\b(?:january|jan)\b/i },
  { month: 2, regex: /\b(?:february|feb)\b/i },
  { month: 3, regex: /\b(?:march|mar(?=\s+(?:20\d{2}|savings|expenses|spending|income|budget)))\b/i },
  { month: 4, regex: /\b(?:april|apr)\b/i },
  { month: 5, regex: /\b(?:(?:in|for|of|during)\s+may\b|may(?='s|\s+(?:20\d{2}|savings|expenses|spending|income|budget))\b)/i },
  { month: 6, regex: /\b(?:june|jun)\b/i },
  { month: 7, regex: /\b(?:july|jul)\b/i },
  { month: 8, regex: /\b(?:august|aug)\b/i },
  { month: 9, regex: /\b(?:september|sept|sep)\b/i },
  { month: 10, regex: /\b(?:october|oct)\b/i },
  { month: 11, regex: /\b(?:november|nov)\b/i },
  { month: 12, regex: /\b(?:december|dec)\b/i },
];

const shiftMonth = (yyyyMm, delta) => {
  const [y, m] = yyyyMm.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

const isValidMonth = (val) => typeof val === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(val);

const resolveRequestedMonth = (question, currentMonth) => {
  const q = question.toLowerCase();

  // Explicit YYYY-MM
  const isoMatch = q.match(/\b(20\d{2})-(0[1-9]|1[0-2])\b/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}`;
  }

  // Relative phrases
  if (/\b(last|previous|prev)\s+month\b/i.test(q)) {
    return shiftMonth(currentMonth, -1);
  }
  if (/\b(this|current)\s+month\b/i.test(q)) {
    return currentMonth;
  }

  // Named month with optional year
  for (const { month, regex } of MONTH_PATTERNS) {
    const match = q.match(regex);
    if (match) {
      const yearNearby = q.match(new RegExp(`(?:${match[0]}\\s*(?:,|of)?\\s*(20\\d{2})|(20\\d{2})\\s*${match[0]})`, 'i'));
      let year = yearNearby ? Number(yearNearby[1] || yearNearby[2]) : null;
      if (!year) {
        const [curY, curM] = currentMonth.split('-').map(Number);
        year = month > curM ? curY - 1 : curY;
      }
      return `${year}-${String(month).padStart(2, '0')}`;
    }
  }

  return null;
};

const getMonthDateRange = (yyyyMm) => {
  const [year, monthNum] = yyyyMm.split('-').map(Number);
  return {
    start: new Date(year, monthNum - 1, 1),
    end: new Date(year, monthNum, 0, 23, 59, 59, 999),
  };
};

// @route   POST /api/chat/message
export const sendMessage = async (req, res, next) => {
  try {
    const { question, sessionId = 'default-session', selectedMonth } = req.body;

    if (!question || !question.trim()) {
      return res.status(400).json({ success: false, message: 'Please provide a message or question.' });
    }

    const cleanQuestion = question.trim();
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const activeMonth = isValidMonth(selectedMonth) ? selectedMonth : currentMonth;
    const requestedMonth = resolveRequestedMonth(cleanQuestion, currentMonth);
    const targetMonth = requestedMonth || activeMonth;
    const prevMonth = shiftMonth(currentMonth, -1);

    // 1. Save user question message
    await ChatMessage.create({
      userId: req.user._id,
      sessionId,
      role: 'user',
      content: cleanQuestion,
    });

    // 2. Compute exact financial figures from verified database records (Strict requirement: AI must NOT invent numbers)
    const monthsToFetch = Array.from(new Set([activeMonth, prevMonth, targetMonth]));
    const summaryResults = await Promise.all(
      monthsToFetch.map(async (m) => {
        const [summary, budget] = await Promise.all([
          getDashboardSummary(req.user._id, m),
          getBudgetOverview(req.user._id, m),
        ]);
        return [m, { summary, budget }];
      })
    );
    const byMonth = Object.fromEntries(summaryResults);

    const activeData = byMonth[activeMonth];
    const prevData = byMonth[prevMonth];
    const targetData = byMonth[targetMonth];

    // Historical monthly breakdown across all recorded months
    const monthlyAgg = await Transaction.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(req.user._id) } },
      {
        $group: {
          _id: {
            month: { $dateToString: { format: '%Y-%m', date: '$date' } },
            type: '$type',
          },
          total: { $sum: '$amount' },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.month': -1 } },
    ]);

    const historyMap = {};
    for (const row of monthlyAgg) {
      const m = row._id.month;
      if (!historyMap[m]) {
        historyMap[m] = { month: m, income: 0, expenses: 0, savings: 0, transactionCount: 0 };
      }
      if (row._id.type === 'income') historyMap[m].income += row.total;
      if (row._id.type === 'expense') historyMap[m].expenses += row.total;
      historyMap[m].transactionCount += row.count;
    }
    const monthlyHistory = Object.values(historyMap)
      .map((entry) => ({
        ...entry,
        savings: entry.income - entry.expenses,
      }))
      .sort((a, b) => b.month.localeCompare(a.month))
      .slice(0, 24);

    // Top 5 highest expenses & top merchants for the target month
    const { start: targetStart, end: targetEnd } = getMonthDateRange(targetMonth);
    const [topExpenses, topMerchants] = await Promise.all([
      Transaction.find({
        userId: req.user._id,
        type: 'expense',
        date: { $gte: targetStart, $lte: targetEnd },
      })
        .sort({ amount: -1 })
        .limit(5)
        .select('title amount category date merchant')
        .lean(),
      Transaction.aggregate([
        {
          $match: {
            userId: new mongoose.Types.ObjectId(req.user._id),
            type: 'expense',
            date: { $gte: targetStart, $lte: targetEnd },
            merchant: { $nin: [null, ''] },
          },
        },
        {
          $group: {
            _id: '$merchant',
            total: { $sum: '$amount' },
            count: { $sum: 1 },
          },
        },
        { $sort: { total: -1 } },
        { $limit: 5 },
      ]),
    ]);

    // 3. Check for specific merchant/keyword mentions or vector matches
    const vectorMatches = await searchSemanticTransactions({
      userId: req.user._id,
      queryText: cleanQuestion,
      limit: 5,
    });

    const specificTxIds = vectorMatches.map(v => v.transactionId).filter(Boolean);
    let matchedTransactions = [];
    if (specificTxIds.length > 0) {
      matchedTransactions = await Transaction.find({
        _id: { $in: specificTxIds },
        userId: req.user._id,
      }).select('title amount category date merchant').lean();
    }

    // 4. Check for top products
    const topProducts = await Product.find({ userId: req.user._id })
      .sort({ totalPurchasesCount: -1 })
      .limit(5)
      .select('name totalPurchasesCount totalAmountSpent averageUnitPrice')
      .lean();

    // 5. Structure ground-truth financial context
    const financialSummary = {
      month: activeMonth,
      currentCalendarMonth: currentMonth,
      targetMonth,
      requestedMonth,
      lifetimeBalance: activeData.summary.summaryCards.totalBalance,
      totalIncome: activeData.summary.summaryCards.totalIncome,
      totalExpenses: activeData.summary.summaryCards.totalExpenses,
      netBalance: activeData.summary.summaryCards.savings,
      monthlyBudget: activeData.budget.overall.budget,
      remainingBudget: activeData.budget.overall.remaining,
      budgetUsedPercentage: activeData.budget.overall.percentage,
      topCategory: activeData.summary.categoryBreakdown[0]?.category || 'None',
      topCategoryAmount: activeData.summary.categoryBreakdown[0]?.total || 0,
      categoryBreakdown: activeData.summary.categoryBreakdown.slice(0, 5),
      previousMonth: {
        month: prevMonth,
        totalIncome: prevData.summary.summaryCards.totalIncome,
        totalExpenses: prevData.summary.summaryCards.totalExpenses,
        savings: prevData.summary.summaryCards.savings,
        monthlyBudget: prevData.budget.overall.budget,
        remainingBudget: prevData.budget.overall.remaining,
        budgetUsedPercentage: prevData.budget.overall.percentage,
        categoryBreakdown: prevData.summary.categoryBreakdown.slice(0, 5),
      },
      targetMonthSummary: {
        month: targetMonth,
        totalIncome: targetData.summary.summaryCards.totalIncome,
        totalExpenses: targetData.summary.summaryCards.totalExpenses,
        savings: targetData.summary.summaryCards.savings,
        monthlyBudget: targetData.budget.overall.budget,
        remainingBudget: targetData.budget.overall.remaining,
        budgetUsedPercentage: targetData.budget.overall.percentage,
        categoryBreakdown: targetData.summary.categoryBreakdown.slice(0, 5),
      },
      monthlyHistory,
      topExpenses,
      topMerchants: topMerchants.map(m => ({ merchant: m._id, total: m.total, count: m.count })),
      topProducts,
      queryMatches: matchedTransactions,
    };

    // 6. Fetch recent chat history
    const history = await ChatMessage.find({ userId: req.user._id, sessionId })
      .sort({ createdAt: -1 })
      .limit(6)
      .lean();
    history.reverse();

    // 7. Get AI explanation based strictly on calculated financial ground truth
    const answer = await answerFinancialQuery({
      question: cleanQuestion,
      financialSummary,
      chatHistory: history,
    });

    // 8. Save assistant answer
    const assistantMessage = await ChatMessage.create({
      userId: req.user._id,
      sessionId,
      role: 'assistant',
      content: answer,
      financialContext: {
        month: targetMonth,
        totalIncome: targetData.summary.summaryCards.totalIncome,
        totalExpenses: targetData.summary.summaryCards.totalExpenses,
        remainingBudget: targetData.budget.overall.remaining,
      },
    });

    res.json({
      success: true,
      data: assistantMessage,
    });
  } catch (err) {
    next(err);
  }
};

// @route   GET /api/chat/history
export const getChatHistory = async (req, res, next) => {
  try {
    const { sessionId = 'default-session' } = req.query;
    const messages = await ChatMessage.find({ userId: req.user._id, sessionId })
      .sort({ createdAt: 1 })
      .limit(50)
      .lean();

    res.json({ success: true, data: messages });
  } catch (err) {
    next(err);
  }
};

// @route   DELETE /api/chat/clear
export const clearChatHistory = async (req, res, next) => {
  try {
    const { sessionId = 'default-session' } = req.query;
    await ChatMessage.deleteMany({ userId: req.user._id, sessionId });
    res.json({ success: true, message: 'Chat history cleared successfully.' });
  } catch (err) {
    next(err);
  }
};
