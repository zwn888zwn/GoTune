package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInspectStructProducesSafeCommentPreservingRewrite(t *testing.T) {
	filename := writeGoFile(t, `package sample

type layout struct {
	// ready stays with the bool.
	ready bool
	count int64
	retry bool
	name string
}
`)
	result, err := inspectStruct(filename, "layout")
	if err != nil {
		t.Fatal(err)
	}
	if result.Size != 40 || result.OptimizedSize != 32 {
		t.Fatalf("unexpected sizes: %d -> %d", result.Size, result.OptimizedSize)
	}
	if !result.SafeToApply {
		t.Fatalf("expected safe rewrite, got reasons %v", result.SafetyReasons)
	}
	if !strings.Contains(result.OptimizedSource, "// ready stays with the bool.\n\tready bool") {
		t.Fatalf("field comment was not preserved:\n%s", result.OptimizedSource)
	}
}

func TestInspectStructRejectsUnkeyedLiterals(t *testing.T) {
	filename := writeGoFile(t, `package sample

type layout struct {
	ready bool
	count int64
}

var value = layout{true, 1}
`)
	result, err := inspectStruct(filename, "layout")
	if err != nil {
		t.Fatal(err)
	}
	if result.SafeToApply {
		t.Fatal("unkeyed literals must prevent automatic field reordering")
	}
	if !containsReason(result.SafetyReasons, "unkeyed struct literal") {
		t.Fatalf("missing unkeyed literal reason: %v", result.SafetyReasons)
	}
}

func TestInspectStructUsesActiveBuildFiles(t *testing.T) {
	directory := t.TempDir()
	writeTestFile(t, filepath.Join(directory, "go.mod"), "module example.com/layout\n\ngo 1.19\n")
	filename := filepath.Join(directory, "sample.go")
	writeTestFile(t, filename, `package sample

type layout struct {
	ready bool
	count int64
}

`)
	writeTestFile(t, filepath.Join(directory, "excluded.go"), `//go:build never

package sample

type layout struct{ duplicate string }
`)
	result, err := inspectStruct(filename, "layout")
	if err != nil {
		t.Fatal(err)
	}
	if result.Size != 16 {
		t.Fatalf("unexpected active layout size: %d", result.Size)
	}
}

func TestInspectStructChecksPositionalUsesOutsideActiveSource(t *testing.T) {
	for _, filename := range []string{"sample_test.go", "excluded.go"} {
		t.Run(filename, func(t *testing.T) {
			source := `package sample

type layout struct {
	ready bool
	count int64
	retry bool
}
`
			selected := writeGoFile(t, source)
			other := "package sample\nvar value = layout{true, 1, false}\n"
			if filename == "excluded.go" {
				other = "//go:build never\n\n" + other
			}
			writeTestFile(t, filepath.Join(filepath.Dir(selected), filename), other)
			result, err := inspectStruct(selected, "layout")
			if err != nil {
				t.Fatal(err)
			}
			if result.SafeToApply || !containsReason(result.SafetyReasons, "unkeyed struct literal") {
				t.Fatalf("positional use must prevent apply: %+v", result)
			}
			if result.OptimizedSource == "" {
				t.Fatal("unsafe layouts should still have a read-only preview")
			}
		})
	}
}

func TestInspectStructRejectsHiddenFieldOrderUses(t *testing.T) {
	for name, usage := range map[string]string{
		"alias":                "type alias = layout\nvar value = alias{true, 1, false}\n",
		"implicit literal":     "var values = []layout{{true, 1, false}}\n",
		"exported API":         "func Exported() any { return layout{} }\n",
		"anonymous assignment": "var original struct { ready bool; count int64; retry bool }\nvar value layout = original\n",
	} {
		t.Run(name, func(t *testing.T) {
			selected := writeGoFile(t, `package sample

type layout struct {
	ready bool
	count int64
	retry bool
}
`+usage)
			result, err := inspectStruct(selected, "layout")
			if err != nil {
				t.Fatal(err)
			}
			if result.SafeToApply {
				t.Fatalf("%s must prevent apply", name)
			}
		})
	}
}

func TestInspectStructPreservesKeyedLiteralsAndFieldTags(t *testing.T) {
	selected := writeGoFile(t, "package sample\n\ntype layout struct {\n"+
		"\t// ready flag\n\tready bool `json:\"ready\"`\n\tcount int64\n\tretry bool\n}\n"+
		"var value = layout{ready: true, count: 1, retry: false}\n"+
		"var unrelated = [][]int{{1, 2}}\n")
	writeTestFile(t, filepath.Join(filepath.Dir(selected), "sample_test.go"), `package sample

import "testing"

func TestLayout(t *testing.T) {
	value := layout{ready: true, count: 1}
	if value.count != 1 {
		t.Fatal(value.count)
	}
}
`)
	result, err := inspectStruct(selected, "layout")
	if err != nil {
		t.Fatal(err)
	}
	if !result.SafeToApply {
		t.Fatalf("keyed literals should remain safe: %v", result.SafetyReasons)
	}
	if !strings.Contains(result.OptimizedSource, "// ready flag\n\tready bool `json:\"ready\"`") ||
		!strings.Contains(result.OptimizedSource, "layout{ready: true, count: 1, retry: false}") {
		t.Fatalf("tags, comments, or initializer changed:\n%s", result.OptimizedSource)
	}
}

func TestInspectStructResolvesModuleImports(t *testing.T) {
	directory := t.TempDir()
	writeTestFile(t, filepath.Join(directory, "go.mod"), "module example.com/layout\n\ngo 1.19\n")
	writeTestFile(t, filepath.Join(directory, "dep", "value.go"), `package dep

type Value struct{ Count int64 }
`)
	filename := filepath.Join(directory, "sample.go")
	writeTestFile(t, filename, `package sample

import "example.com/layout/dep"

type layout struct {
	ready bool
	value dep.Value
	retry bool
}
`)
	result, err := inspectStruct(filename, "layout")
	if err != nil {
		t.Fatal(err)
	}
	if result.Size != 24 || result.OptimizedSize != 16 {
		t.Fatalf("unexpected imported layout sizes: %d -> %d", result.Size, result.OptimizedSize)
	}
	if result.Fields[1].Type != "dep.Value" {
		t.Fatalf("module type was not resolved: %s", result.Fields[1].Type)
	}
}

func TestInspectStructAllowsUnrelatedFormatting(t *testing.T) {
	for name, code := range map[string]string{
		"plain text":     "import \"fmt\"\nfunc logReady() { fmt.Println(\"ready\") }\n",
		"field value":    "import f \"fmt\"\nfunc logReady() { value := layout{count: 1}; f.Printf(\"%d\", value.count) }\n",
		"writer":         "import (\"fmt\"; \"io\")\nfunc logReady() { value := layout{count: 1}; fmt.Fprintf(io.Discard, \"%d\", value.count) }\n",
		"dot import":     "import . \"fmt\"\nfunc logReady() { Println(\"ready\") }\n",
		"recursive type": "import \"fmt\"\ntype other struct { next *other; label string }\nfunc logReady() { fmt.Println(other{}) }\n",
	} {
		t.Run(name, func(t *testing.T) {
			filename := writeGoFile(t, "package sample\n"+code+"\ntype layout struct {\n ready bool\n count int64\n retry bool\n}\n")
			result, err := inspectStruct(filename, "layout")
			if err != nil {
				t.Fatal(err)
			}
			if !result.SafeToApply || result.OptimizedSource == "" {
				t.Fatalf("unrelated formatting must allow apply: %v", result.SafetyReasons)
			}
		})
	}
}

func TestInspectStructProtectsFormattedLayouts(t *testing.T) {
	for name, code := range map[string]string{
		"value":    "func show() { fmt.Println(layout{ready: true}) }",
		"pointer":  "func show() { value := layout{}; fmt.Println(&value) }",
		"slice":    "func show() { fmt.Println([]layout{{ready: true}}) }",
		"dynamic":  "func show() { var value any = layout{}; fmt.Println(value) }",
		"variadic": "func show() { values := []any{layout{}}; fmt.Println(values...) }",
		"indirect": "var printValue = fmt.Println\nfunc show() { printValue(layout{}) }",
	} {
		t.Run(name, func(t *testing.T) {
			filename := writeGoFile(t, "package sample\nimport \"fmt\"\ntype layout struct {\n ready bool\n count int64\n retry bool\n}\n"+code+"\n")
			result, err := inspectStruct(filename, "layout")
			if err != nil {
				t.Fatal(err)
			}
			if result.SafeToApply || !containsReason(result.SafetyReasons, "fmt") {
				t.Fatalf("formatted layout must remain preview-only: %v", result.SafetyReasons)
			}
		})
	}
}

func TestInspectStructChecksFormattingInOtherFiles(t *testing.T) {
	for _, file := range []string{"sample_test.go", "excluded.go"} {
		for _, formatted := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/layout=%t", file, formatted), func(t *testing.T) {
				filename := writeGoFile(t, "package sample\ntype layout struct {\n ready bool\n count int64\n retry bool\n}\n")
				argument := "\"ready\""
				if formatted {
					argument = "layout{}"
				}
				other := "package sample\nimport \"fmt\"\nfunc show() { fmt.Println(" + argument + ") }\n"
				if file == "excluded.go" {
					other = "//go:build never\n\n" + other
				}
				writeTestFile(t, filepath.Join(filepath.Dir(filename), file), other)
				result, err := inspectStruct(filename, "layout")
				if err != nil {
					t.Fatal(err)
				}
				unsafe := formatted || file == "excluded.go"
				if result.SafeToApply == unsafe {
					t.Fatalf("incorrect formatting safety for %s: %v", file, result.SafetyReasons)
				}
			})
		}
	}
}

func TestInspectStructProtectsFormattedGenericLayouts(t *testing.T) {
	filename := writeGoFile(t, `package sample

import "fmt"

type layout[T any] struct {
	ready bool
	count int64
	retry bool
}

func show() { fmt.Println(layout[int]{}) }
`)
	result, err := inspectStruct(filename, "layout")
	if err != nil {
		t.Fatal(err)
	}
	if result.SafeToApply || !containsReason(result.SafetyReasons, "fmt") {
		t.Fatalf("generic formatting must remain preview-only: %v", result.SafetyReasons)
	}
}

func writeGoFile(t *testing.T, source string) string {
	t.Helper()
	directory := t.TempDir()
	writeTestFile(t, filepath.Join(directory, "go.mod"), "module example.com/sample\n\ngo 1.19\n")
	filename := filepath.Join(directory, "sample.go")
	writeTestFile(t, filename, source)
	return filename
}

func writeTestFile(t *testing.T, filename, source string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(filename), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filename, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}
}

func containsReason(reasons []string, part string) bool {
	for _, reason := range reasons {
		if strings.Contains(reason, part) {
			return true
		}
	}
	return false
}
