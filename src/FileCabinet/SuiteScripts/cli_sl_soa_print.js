/**
 * @NApiVersion 2.1
 * @NScriptType Suitelet
 *
 * File:          cli_sl_soa_print.js
 * Name:          CLI SOA Print SL
 * Script ID:     customscript_cli_sl_soa_print
 * Deployment ID: customdeploy_cli_sl_soa_print
 *
 * Prints the Statement of Account (SOA) of one lease contract as a PDF.
 *
 * Open it with the Sales Order's internal ID:
 *   <suitelet url>&soId=25
 * Optional: &from=11/1/2026&to=11/30/2026  (your own date format; default = current month)
 * Optional: &debug=T  shows the statement data as text instead of a PDF.
 *           Use it to check the numbers before looking at the layout.
 *
 * The data comes from cli_lib_soa.js. The layout is the Advanced PDF/HTML template
 * whose ID is TEMPLATE_ID (file SOA.html).
 */
define([
    'N/render',
    'N/format',
    'N/log',
    './cli_lib_soa'
], (render, format, log, soaLib) => {

    // ID of the Advanced PDF/HTML template record (Customization > Forms > Advanced PDF/HTML Templates)
    const TEMPLATE_ID = 'CUSTTMPL_CLI_SOA';

    const parseDate = text => text ? format.parse({ value: text, type: format.Type.DATE }) : null;

    function onRequest(context) {

        const params = context.request.parameters;

        log.debug({ title: 'SOA print request', details: params });

        try {

            if (!/^[0-9]+$/.test(params.soId || '')) {
                context.response.write('Add the Sales Order internal ID to the URL, for example &soId=25');
                return;
            }

            const statement = soaLib.getStatement({
                soId: params.soId,
                from: parseDate(params.from),
                to: parseDate(params.to)
            });

            // Check mode: the data as text
            if (params.debug === 'T') {
                context.response.setHeader({ name: 'Content-Type', value: 'text/plain' });
                context.response.write(JSON.stringify(statement, null, 2));
                return;
            }

            const renderer = render.create();
            renderer.setTemplateByScriptId({ scriptId: TEMPLATE_ID });
            renderer.addCustomDataSource({
                format: render.DataSource.OBJECT,
                alias: 'soa',
                data: statement
            });

            const pdf = renderer.renderAsPdf();
            pdf.name = statement.soaNumber + '.pdf';

            context.response.writeFile({ file: pdf, isInline: true });

            log.audit({ title: 'SOA printed', details: { soId: params.soId, soaNumber: statement.soaNumber } });

        } catch (e) {

            // Show the reason instead of a blank error page
            log.error({ title: 'SOA print failed', details: { name: e.name, message: e.message, stack: e.stack } });
            context.response.write('The statement could not be printed: ' + (e.message || e.name));
        }
    }

    return { onRequest };
});