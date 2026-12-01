/**
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 *
 * File:      cli_lib_soa.js
 * Purpose:   Builds the data of a Statement of Account (SOA) for ONE lease contract
 *            (Sales Order). Used by cli_sl_soa_print.js, which feeds it to the
 *            SOA advanced PDF template.
 *
 * What the statement contains:
 *  - Billing and payment history of the period: the invoices created from the
 *    contract (charges), and the payments and credit memos applied to them.
 *  - Account summary: previous balance, current charges, payments, adjustments,
 *    balance due.
 *  - Future billings: the Billing Schedules that have no invoice yet.
 *
 * Two parts:
 *  1. buildStatement()  Pure math and formatting. No NetSuite calls, easy to test.
 *  2. fetch... / getStatement()  The NetSuite searches that feed it.
 */
define([
    'N/search',
    'N/record',
    'N/format',
    'N/config',
    'N/log',
    './cli_lib_invoice'
], (search, record, format, config, log, invoiceLib) => {

    const CURRENCY = 'PHP';
    const SO_FIELD = 'custrecord_cli_bs_sales_order';
    const INVOICE_FIELD = invoiceLib.INVOICE_FIELD;
    const BILL_TYPE = 'customrecord_cli_billing_schedule';

    // A statement with more rows than this would be cut short, so it stops instead
    const MAX_ROWS = 1000;

    // ==========================================
    // FORMAT HELPERS
    // ==========================================
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    const round2 = value => Math.round((value + Number.EPSILON) * 100) / 100;

    // 2026-01-05 -> "Jan 05, 2026"
    const formatDate = date => date
        ? MONTHS[date.getMonth()] + ' ' + String(date.getDate()).padStart(2, '0') + ', ' + date.getFullYear()
        : '–';

    // 25000 -> "25,000.00"   (own code: no dependency on the server locale)
    const formatMoney = value => {
        const amount = round2(Number(value) || 0);
        const parts = Math.abs(amount).toFixed(2).split('.');
        const whole = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        return (amount < 0 ? '-' : '') + whole + '.' + parts[1];
    };

    // Zero shows as a dash, like the printed sample
    const moneyOrDash = value => Math.abs(value) < 0.005 ? '–' : formatMoney(value);

    const withCurrency = value => CURRENCY + ' ' + formatMoney(value);

    const midnight = date => new Date(date.getFullYear(), date.getMonth(), date.getDate());

    // ==========================================
    // 1. BUILD THE STATEMENT (pure, no NetSuite calls)
    //
    // input.invoices : [{ tranId, date, dueDate, amount, remaining, memo }]
    // input.applied  : [{ tranId, date, amount, kind: 'payment' | 'credit' }]
    // input.schedules: [{ name, period, from, to, dueDate, amount }]  (not invoiced yet)
    // ==========================================
    const buildStatement = input => {

        const from = midnight(input.periodFrom);
        const to = midnight(input.periodTo);

        // Everything that changes the balance, as one list of events
        const events = [];

        input.invoices.forEach(invoice => events.push({
            kind: 'charge',
            date: midnight(invoice.date),
            reference: invoice.tranId,
            description: invoice.memo || ('Invoice ' + invoice.tranId),
            amount: invoice.amount
        }));

        input.applied.forEach(item => events.push({
            kind: item.kind,
            date: midnight(item.date),
            reference: item.tranId,
            description: item.kind === 'credit' ? 'Credit Memo / Adjustment' : 'Payment Received',
            amount: item.amount
        }));

        // Balance effect: charges add, payments and credits subtract
        const effect = event => event.kind === 'charge' ? event.amount : -event.amount;

        // ----- Previous balance: everything before the period -----
        const previousBalance = round2(
            events.filter(e => e.date < from).reduce((sum, e) => sum + effect(e), 0)
        );

        // ----- Events inside the period: by date, charges before payments on the same day -----
        const inPeriod = events
            .filter(e => e.date >= from && e.date <= to)
            .sort((a, b) =>
                a.date - b.date ||
                (a.kind === 'charge' ? 0 : 1) - (b.kind === 'charge' ? 0 : 1) ||
                String(a.reference).localeCompare(String(b.reference)));

        const sumOf = (list, kinds) =>
            round2(list.filter(e => kinds.includes(e.kind)).reduce((sum, e) => sum + e.amount, 0));

        const currentCharges = sumOf(inPeriod, ['charge']);
        const paymentsReceived = sumOf(inPeriod, ['payment']);
        const adjustments = sumOf(inPeriod, ['credit']);
        const balanceDue = round2(previousBalance + currentCharges - paymentsReceived - adjustments);

        // ----- History table with a running balance -----
        let running = previousBalance;

        const history = [{
            isBeginning: true,
            date: formatDate(from),
            description: 'Beginning Balance',
            reference: '–',
            charges: formatMoney(0),
            payments: formatMoney(0),
            balance: formatMoney(previousBalance)
        }];

        inPeriod.forEach(event => {
            running = round2(running + effect(event));
            history.push({
                isBeginning: false,
                date: formatDate(event.date),
                description: event.description,
                reference: event.reference || '–',
                charges: event.kind === 'charge' ? formatMoney(event.amount) : '–',
                payments: event.kind === 'charge' ? '–' : formatMoney(event.amount),
                balance: formatMoney(running)
            });
        });

        // ----- Due date: the oldest invoice that is still open -----
        const open = input.invoices
            .filter(i => (Number(i.remaining) || 0) > 0.005 && i.dueDate)
            .sort((a, b) => a.dueDate - b.dueDate);

        // ----- Future billings: schedules without an invoice, by due date -----
        const schedules = input.schedules.slice().sort((a, b) => a.dueDate - b.dueDate);

        const future = schedules.map(s => ({
            dueDate: formatDate(s.dueDate),
            description: 'Lease Billing - Period ' + s.period + ' (' + formatDate(s.from) + ' to ' + formatDate(s.to) + ')',
            contractNo: input.contractNo,
            monthlyRate: formatMoney(input.monthlyRate),
            escalation: '–',   // the contract math has no escalation yet
            amount: formatMoney(s.amount)
        }));

        return {
            soaNumber: input.soaNumber,
            statementDate: formatDate(midnight(input.statementDate)),
            periodText: formatDate(from) + ' – ' + formatDate(to),
            dueDate: open.length ? formatDate(midnight(open[0].dueDate)) : '–',
            accountNo: input.accountNo,
            customerName: input.customerName,
            unit: input.unit,
            contractNo: input.contractNo,
            contact: input.contact,
            company: input.company,

            previousBalance: withCurrency(previousBalance),
            currentCharges: withCurrency(currentCharges),
            paymentsReceived: withCurrency(paymentsReceived),
            adjustments: withCurrency(adjustments),
            balanceDue: withCurrency(balanceDue),

            history,
            historyTotals: {
                charges: formatMoney(currentCharges),
                payments: formatMoney(paymentsReceived + adjustments),
                balance: formatMoney(balanceDue)
            },

            future,
            futureTotal: formatMoney(schedules.reduce((sum, s) => sum + s.amount, 0)),

            // Raw numbers for checking (not printed)
            raw: { previousBalance, currentCharges, paymentsReceived, adjustments, balanceDue }
        };
    };

    // ==========================================
    // 2. THE NETSUITE SEARCHES
    // ==========================================

    // First page of a search. More than MAX_ROWS rows would give a wrong statement, so stop.
    const fetchRows = searchObject => {
        const paged = searchObject.runPaged({ pageSize: MAX_ROWS });

        if (paged.count > MAX_ROWS) {
            throw new Error('The contract has ' + paged.count + ' rows to list, the limit is ' + MAX_ROWS + '.');
        }

        return paged.count ? paged.fetch({ index: 0 }).data : [];
    };

    // Search dates come back as text in the user's date format
    const parseDate = text => text ? format.parse({ value: text, type: format.Type.DATE }) : null;

    // Invoices created from the Sales Order
    const fetchInvoices = soId => {

        const rows = fetchRows(search.create({
            type: search.Type.INVOICE,
            filters: [
                ['createdfrom', search.Operator.ANYOF, soId],
                'AND', ['mainline', search.Operator.IS, 'T'],
                'AND', ['voided', search.Operator.IS, 'F']
            ],
            columns: ['trandate', 'tranid', 'memo', 'total', 'amountremaining', 'duedate']
        }));

        return rows.map(row => ({
            tranId: row.getValue('tranid'),
            date: parseDate(row.getValue('trandate')),
            dueDate: parseDate(row.getValue('duedate')),
            amount: Number(row.getValue('total')) || 0,
            remaining: Number(row.getValue('amountremaining')) || 0,
            memo: row.getValue('memo')
        }));
    };

    // Payments and credit memos applied to those invoices.
    // One row per application, with the amount applied to THAT invoice.
    const fetchApplied = soId => {

        const rows = fetchRows(search.create({
            type: search.Type.TRANSACTION,
            filters: [
                ['type', search.Operator.ANYOF, ['CustPymt', 'CustCred']],
                'AND', ['appliedtotransaction.createdfrom', search.Operator.ANYOF, soId]
            ],
            columns: ['trandate', 'tranid', 'type', 'appliedtolinkamount', 'appliedtotransaction']
        }));

        const seen = {};
        const applied = [];

        rows.forEach(row => {
            // A payment applied to two invoices is two rows. The same pair twice is a duplicate.
            const key = row.id + '|' + row.getValue('appliedtotransaction');
            if (seen[key]) return;
            seen[key] = true;

            applied.push({
                tranId: row.getValue('tranid'),
                date: parseDate(row.getValue('trandate')),
                amount: Math.abs(Number(row.getValue('appliedtolinkamount')) || 0),
                kind: row.getValue('type') === 'CustCred' ? 'credit' : 'payment'
            });
        });

        return applied;
    };

    // Billing Schedules that have no invoice yet
    const fetchSchedules = soId => fetchRows(search.create({
        type: BILL_TYPE,
        filters: [
            [SO_FIELD, search.Operator.ANYOF, soId],
            'AND', [INVOICE_FIELD, search.Operator.ANYOF, '@NONE@']
        ],
        columns: [
            'name', 'custrecord_cli_bs_period', 'custrecord_cli_bs_from',
            'custrecord_cli_bs_to', 'custrecord_cli_bs_due_date', 'custrecord_cli_bs_amount'
        ]
    })).map(row => ({
        name: row.getValue('name'),
        period: row.getValue('custrecord_cli_bs_period'),
        from: parseDate(row.getValue('custrecord_cli_bs_from')),
        to: parseDate(row.getValue('custrecord_cli_bs_to')),
        dueDate: parseDate(row.getValue('custrecord_cli_bs_due_date')),
        amount: Number(row.getValue('custrecord_cli_bs_amount')) || 0
    }));

    // Company name and address for the header. Cosmetic, so a failure only gets logged.
    const fetchCompany = () => {
        try {
            const info = config.load({ type: config.Type.COMPANY_INFORMATION });
            const parts = [
                info.getValue({ fieldId: 'mainaddress_text' }),
                info.getValue({ fieldId: 'phone' }),
                info.getValue({ fieldId: 'email' }),
                info.getValue({ fieldId: 'employerid' })
            ].filter(Boolean).map(text => String(text).replace(/\s*[\r\n]+\s*/g, ', '));

            return { name: info.getValue({ fieldId: 'companyname' }) || '', line: parts.join('  |  ') };
        } catch (e) {
            log.error({ title: 'SOA company information not read', details: e.message });
            return { name: '', line: '' };
        }
    };

    // ==========================================
    // GET THE STATEMENT OF ONE SALES ORDER
    // options: { soId, from: Date|null, to: Date|null }
    // Default period: the current calendar month.
    // ==========================================
    const getStatement = options => {

        const today = new Date();
        const periodFrom = options.from || new Date(today.getFullYear(), today.getMonth(), 1);
        const periodTo = options.to || new Date(today.getFullYear(), today.getMonth() + 1, 0);

        if (periodTo < periodFrom) throw new Error('The period end is before the period start.');

        log.debug({ title: 'SOA requested', details: { soId: options.soId, periodFrom, periodTo } });

        // ----- Contract and customer -----
        const so = record.load({ type: record.Type.SALES_ORDER, id: options.soId });
        const customerId = so.getValue({ fieldId: 'entity' });

        const customer = search.lookupFields({
            type: search.Type.CUSTOMER,
            id: customerId,
            columns: ['entityid', 'phone', 'email']
        });

        const units = [];
        for (let i = 0; i < so.getLineCount({ sublistId: 'item' }); i++) {
            units.push(so.getSublistText({ sublistId: 'item', fieldId: 'item', line: i }));
        }

        const contractNo = so.getValue({ fieldId: 'tranid' });

        // ----- Transactions -----
        const invoices = fetchInvoices(options.soId);
        const applied = fetchApplied(options.soId);
        const schedules = fetchSchedules(options.soId);

        log.audit({
            title: 'SOA data read',
            details: { soId: options.soId, invoices: invoices.length, applied: applied.length, schedules: schedules.length }
        });

        const statement = buildStatement({
            soaNumber: 'SOA-' + contractNo + '-' + periodFrom.getFullYear() + String(periodFrom.getMonth() + 1).padStart(2, '0'),
            statementDate: today,
            periodFrom,
            periodTo,
            accountNo: customer.entityid || '',
            customerName: so.getText({ fieldId: 'entity' }),
            unit: units.join(', '),
            contractNo,
            contact: [customer.phone, customer.email].filter(Boolean).join(' / '),
            monthlyRate: Number(so.getValue({ fieldId: 'custbody_cli_monthly_rental' })) || 0,
            company: fetchCompany(),
            invoices,
            applied,
            schedules
        });

        log.audit({ title: 'SOA built', details: statement.raw });

        return statement;
    };

    return { buildStatement, getStatement, formatMoney, formatDate };
});