import unittest

from app import ParseError, parse_sql, statement_lineage, statement_tables


class SqlParseContracts(unittest.TestCase):
    def test_parser_extracts_field_flow_and_scrubs_string_literals(self):
        parsed = parse_sql("SELECT customer_id AS customer_key FROM customer WHERE customer_id = 'SYNTHETIC_SECRET'", "postgres")
        self.assertIn({"source": "customer.customer_id", "target": "customer.customer_key"}, parsed["field_flows"])
        self.assertNotIn("SYNTHETIC_SECRET", parsed["scrubbed_sql"])

    def test_parser_rejects_unsupported_dialects_with_safe_error(self):
        with self.assertRaisesRegex(ParseError, "unsupported_dialect"):
            parse_sql("SELECT 1", "sqlite")

    def test_parser_reports_malformed_sql_without_echoing_source(self):
        with self.assertRaisesRegex(ParseError, "sql_parse_failed") as error:
            parse_sql("SELECT 'SYNTHETIC_SECRET' FROM", "postgres")
        self.assertNotIn("SYNTHETIC_SECRET", str(error.exception))

    def test_lineage_resolves_each_output_column_through_joins_and_aggregates(self):
        schema = {"analytics.stg_orders": {"order_id": "int", "department_id": "int", "amount": "numeric"},
                  "public.departments": {"department_id": "int", "department_name": "text"}}
        result = statement_lineage(
            'select d.department_name, count(o.order_id) as order_count, sum(o.amount) as order_amount '
            'from "db"."analytics"."stg_orders" o join "db"."public"."departments" d on o.department_id = d.department_id '
            "where o.amount > 100 group by d.department_name", "postgres", schema)
        self.assertEqual(result["reads"], ["analytics.stg_orders", "public.departments"])
        self.assertEqual(result["columns"], [
            {"column": "department_name", "kind": "direct", "sources": [{"table": "public.departments", "column": "department_name"}]},
            {"column": "order_count", "kind": "derived", "sources": [{"table": "analytics.stg_orders", "column": "order_id"}]},
            {"column": "order_amount", "kind": "derived", "sources": [{"table": "analytics.stg_orders", "column": "amount"}]},
        ])
        self.assertEqual(result["unresolved"], [])
        self.assertNotIn("100", str(result))

    def test_lineage_reads_databricks_views(self):
        # Decision 73: Unity Catalog view text (backtick identifiers, catalog-qualified names) in the databricks dialect.
        schema = {"sales.orders": {"customer_id": "bigint", "amount": "decimal"}, "sales.customers": {"customer_id": "bigint", "region": "string"}}
        result = statement_lineage("select c.region, sum(o.amount) as total from `harbor`.`sales`.`orders` o join `harbor`.`sales`.`customers` c "
                                   "on c.customer_id = o.customer_id where o.amount > 'SYNTHETIC_SECRET' group by c.region", "databricks", schema)
        self.assertEqual(result["reads"], ["sales.customers", "sales.orders"])
        self.assertIn({"column": "total", "kind": "derived", "sources": [{"table": "sales.orders", "column": "amount"}]}, result["columns"])
        self.assertNotIn("SYNTHETIC_SECRET", str(result))

    def test_lineage_never_invents_sources_for_tables_outside_the_schema(self):
        result = statement_lineage("select o.order_id, c.claim_amount from analytics.stg_orders o left join billing.claims c on c.order_id = o.order_id",
                                   "postgres", {"analytics.stg_orders": {"order_id": "int"}})
        self.assertEqual(result["missing_tables"], ["billing.claims"])
        self.assertEqual(result["unresolved"], ["claim_amount"])

    def test_lineage_reads_sql_server_views(self):
        result = statement_lineage("SELECT d.department_id, COUNT_BIG(o.order_id) AS order_count FROM dbo.departments d "
                                   "LEFT JOIN dbo.orders o ON o.department_id = d.department_id GROUP BY d.department_id", "sql_server",
                                   {"dbo.departments": {"department_id": "int"}, "dbo.orders": {"order_id": "int", "department_id": "int"}})
        self.assertEqual([column["column"] for column in result["columns"]], ["department_id", "order_count"])

    def test_tables_names_exactly_the_tables_lineage_reads_with_no_schema(self):
        # 7 Dec 2026: profiling first asks which tables a view reads, then sends lineage only those tables' columns.
        sql = "CREATE VIEW rpt.v AS SELECT o.id, c.name FROM orders o JOIN sales.customers c ON c.id = o.customer_id"
        schema = {"rpt.orders": {"id": "int", "customer_id": "int"}, "sales.customers": {"id": "int", "name": "text"}, "rpt.unrelated": {"x": "int"}}
        reads = statement_tables(sql, "sql_server", "rpt")["reads"]
        self.assertEqual(reads, ["rpt.orders", "sales.customers"])
        full = statement_lineage(sql, "sql_server", schema, "rpt")
        named = statement_lineage(sql, "sql_server", {name: schema[name] for name in reads if name in schema}, "rpt")
        self.assertEqual(full, named)
        with self.assertRaises(ParseError):
            statement_tables("DELETE FROM orders", "postgres")


if __name__ == "__main__":
    unittest.main()
