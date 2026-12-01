/**
 * @NApiVersion 2.1
 * @NScriptType MapReduceScript
 * @NModuleScope SameAccount
 *
 * File:          cli_mr_invoice_generation.js
 * Name:          CLI Invoice Generation MR
 * Script ID:     customscript_cli_mr_invoice_generation
 * Deployment ID: customdeploy_cli_mr_invoice_generation
 *
 * Creates the Sales Invoices for the Billing Schedules that were ticked on the
 * Invoice Generation page. The Suitelet (cli_sl_invoice_generation.js) starts this
 * script and passes the schedule IDs in the script parameter below.
 *
 * Why Map/Reduce: a Suitelet has 1000 usage units, so it could only create about
 * 15 invoices per click. Map/Reduce has no such limit, it spreads the work over
 * many small jobs.
 *
 * Flow:
 *  getInputData: the selected schedules that still have NO invoice
 *  map         : groups the schedules by Sales Order
 *  reduce      : creates the invoices of ONE Sales Order, one after the other
 *  summarize   : logs how many were created, skipped and failed
 *
 * The invoice itself is built by cli_lib_invoice.js (same folder).
 */
define([
    'N/runtime',
    'N/search',
    'N/log',
    './cli_lib_invoice'
], (runtime, search, log, invoiceLib) => {

    const BILL_TYPE = 'customrecord_cli_billing_schedule';
    const SO_FIELD = 'custrecord_cli_bs_sales_order';
    const INVOICE_FIELD = invoiceLib.INVOICE_FIELD;

    // Script parameter (type Long Text) that holds the selected schedule IDs, e.g. "101,102,110"
    const PARAM_IDS = 'custscript_cli_inv_schedule_ids';

    // "101, 102,abc,102" -> ['101', '102']  (digits only, no repeats)
    const parseIds = text => Array.from(new Set(
        String(text || '')
            .split(',')
            .map(part => part.trim())
            .filter(part => /^[0-9]+$/.test(part))
    ));

    // ==========================================
    // GET INPUT DATA
    // Only schedules that are still unbilled. A schedule invoiced a moment ago,
    // or by an earlier run, is left out here.
    // ==========================================
    function getInputData() {

        const raw = runtime.getCurrentScript().getParameter({ name: PARAM_IDS });
        const ids = parseIds(raw);

        log.audit({ title: 'Invoice Generation MR started', details: { selected: ids.length } });

        if (!ids.length) {
            log.error({ title: 'No schedule IDs received', details: { parameter: PARAM_IDS, raw } });
            return [];
        }

        return search.create({
            type: BILL_TYPE,
            filters: [
                ['internalid', search.Operator.ANYOF, ids],
                'AND',
                [INVOICE_FIELD, search.Operator.ANYOF, '@NONE@']
            ],
            columns: [SO_FIELD, 'custrecord_cli_bs_period']
        });
    }

    // ==========================================
    // MAP
    // One input per schedule. The key is its Sales Order, so every schedule of the
    // same Sales Order lands in the same reduce call. That keeps two invoices from
    // being created from one Sales Order at the same time.
    // ==========================================
    function map(context) {

        const row = JSON.parse(context.value);
        const soField = row.values[SO_FIELD];
        const soId = soField && soField.value ? soField.value : soField;

        log.debug({ title: 'Map', details: { schedule: row.id, salesOrder: soId } });

        if (!soId) {
            log.error({ title: 'Schedule without a Sales Order', details: { schedule: row.id } });
            return;
        }

        context.write({
            key: String(soId),
            value: JSON.stringify({
                id: row.id,
                period: Number(row.values.custrecord_cli_bs_period) || 0
            })
        });
    }

    // ==========================================
    // REDUCE
    // All the schedules of ONE Sales Order, oldest period first.
    // The result of each schedule is written out for summarize.
    // ==========================================
    function reduce(context) {

        const schedules = context.values
            .map(value => JSON.parse(value))
            .sort((a, b) => a.period - b.period);

        log.debug({
            title: 'Reduce',
            details: { salesOrder: context.key, schedules: schedules.map(s => s.id) }
        });

        schedules.forEach(schedule => {

            // Stop before the 5000-unit limit of one reduce call
            if (!invoiceLib.hasEnoughUsage()) {
                context.write({
                    key: schedule.id,
                    value: JSON.stringify({
                        scheduleId: schedule.id, ok: false, skipped: true,
                        message: 'Not processed: usage limit of this job reached. Generate again.'
                    })
                });
                return;
            }

            const result = invoiceLib.createInvoiceFromSchedule(schedule.id);

            context.write({ key: schedule.id, value: JSON.stringify(result) });
        });
    }

    // ==========================================
    // SUMMARIZE
    // The Execution Log is the report. Failures are logged one by one.
    // ==========================================
    function summarize(summary) {

        let created = 0;
        let linkWarnings = 0;
        let skipped = 0;
        let failed = 0;

        summary.output.iterator().each((key, value) => {

            const result = JSON.parse(value);

            if (result.ok) {
                created++;
                if (result.warning) {
                    linkWarnings++;
                    log.error({ title: 'Invoice created but NOT linked', details: result });
                }
            } else if (result.skipped) {
                skipped++;
                log.audit({ title: 'Schedule skipped', details: result });
            } else {
                failed++;
                log.error({ title: 'Schedule failed', details: result });
            }

            return true;
        });

        // Errors NetSuite raised outside our own try/catch
        if (summary.inputSummary.error) {
            log.error({ title: 'Input stage error', details: summary.inputSummary.error });
        }
        summary.mapSummary.errors.iterator().each((key, error) => {
            log.error({ title: 'Map error for ' + key, details: error });
            return true;
        });
        summary.reduceSummary.errors.iterator().each((key, error) => {
            log.error({ title: 'Reduce error for Sales Order ' + key, details: error });
            return true;
        });

        log.audit({
            title: 'Invoice Generation MR finished',
            details: { created, linkWarnings, skipped, failed, seconds: summary.seconds, usage: summary.usage }
        });
    }

    return { getInputData, map, reduce, summarize };
});